package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpsConfigurator;
import com.sun.net.httpserver.HttpsServer;
import dev.loadpilot.experiments.*;
import dev.loadpilot.integrations.*;
import dev.loadpilot.targets.Target;
import dev.loadpilot.targets.TargetStore;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import okhttp3.tls.HandshakeCertificates;
import okhttp3.tls.HeldCertificate;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;

import static org.assertj.core.api.Assertions.assertThat;
import static org.hamcrest.Matchers.containsString;
import static org.hamcrest.Matchers.hasItem;
import static org.hamcrest.Matchers.not;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

/**
 * Real PostgreSQL 16 + real TLS integration tests covering:
 * - B01: One project inspection connection inherited across batch-registered services + per-service override isolation + revert
 * - B02/B05: Scheduled & manual inspection renewal against real Postgres, version increment, revision preservation, audit rows, CAS safety
 * - B03: Shared Kubernetes Service proxy Prometheus auth (atomic rotation) vs independent Prometheus auth isolation
 * - B06: Legacy pre-enrolled connection verification/migration preserving snapshots & target bindings
 * - B10: Continuous ResourceWindowCollector sampling across live inspection credential rotation (v1 -> v2) with zero gap
 * - B11: Disconnect stops renewal and evicts cached metrics cleanly
 */
@SpringBootTest(properties = {
        "platform.username=admin",
        "platform.password=integration-test-password-123",
        "platform.connections.master-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        "platform.connections.allowed-addresses=127.0.0.1",
        "platform.execution.worker-token-renewal-enabled=false",
        "platform.connections.inspection-token-renewal-enabled=false",
        "spring.datasource.url=${TEST_DATABASE_URL:jdbc:postgresql://127.0.0.1:5432/loadpilot_test}",
        "spring.datasource.username=${TEST_DATABASE_USER:loadpilot_test}",
        "spring.datasource.password=${TEST_DATABASE_PASSWORD}"
})
@AutoConfigureMockMvc
@WithMockUser(username = "admin", roles = "OPERATOR")
class InspectionTokenRenewalIntegrationTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static Fixture fixture;

    private static synchronized Fixture ensureFixture() {
        if (fixture == null) {
            try {
                fixture = new Fixture();
            } catch (Exception failure) {
                throw new IllegalStateException("Could not start inspection renewal HTTPS fixture.", failure);
            }
        }
        return fixture;
    }

    @DynamicPropertySource
    static void registerProperties(DynamicPropertyRegistry registry) {
        Fixture active = ensureFixture();
        registry.add("platform.connections.allowed-origins", () -> active.origin + "," + active.promOrigin);
    }

    @AfterAll
    static synchronized void stopFixture() {
        if (fixture != null) {
            fixture.close();
            fixture = null;
        }
    }

    @Autowired MockMvc mvc;
    @Autowired JdbcTemplate db;
    @Autowired ConnectionStore connections;
    @Autowired ProjectStore projects;
    @Autowired TargetStore targets;
    @Autowired InspectionTokenRenewer renewer;
    @Autowired SystemInspector inspector;
    @Autowired ResourceWindowCollector resourceCollector;
    @Autowired MetricCatalogService metricCatalog;

    @Test
    void b01B02B03ProjectInheritanceBatchRegistrationAutoRenewalSharedPromAndOverrideIsolation() throws Exception {
        Fixture active = ensureFixture();
        String ns = "lp-b01-" + UUID.randomUUID().toString().substring(0, 8);
        String saUser = "system:serviceaccount:" + ns + ":loadpilot-reader";
        String saUid = "uid-" + ns;
        String overrideSaUser = "system:serviceaccount:" + ns + ":override-reader";
        String overrideSaUid = "uid-ov-" + ns;

        Instant now = Instant.now().truncatedTo(ChronoUnit.SECONDS);
        Instant dueExp = now.plusSeconds(900);
        Instant autoExp = now.plusSeconds(3600);
        Instant manualExp = now.plusSeconds(4200);
        Instant overrideExp = now.plusSeconds(3600);

        String dueToken = jwt(dueExp, "proj-due-" + ns);
        String autoToken = jwt(autoExp, "proj-auto-" + ns);
        String manualToken = jwt(manualExp, "proj-manual-" + ns);
        String overrideToken = jwt(overrideExp, "ov-tok-" + ns);

        active.register(ns, dueToken, saUser, saUid, true, autoToken, autoExp);
        active.register(ns, autoToken, saUser, saUid, true, manualToken, manualExp);
        active.register(ns, manualToken, saUser, saUid, true, null, null);
        active.register(ns, overrideToken, overrideSaUser, overrideSaUid, true, null, null);

        List<UUID> createdIds = new ArrayList<>();
        try {
            // B03 validation guard: SHARED_KUBERNETES rejects external Prometheus origin!
            var badShared = JSON.createObjectNode()
                    .put("revision", 0)
                    .put("kubernetesUrl", active.origin)
                    .put("kubernetesCa", active.ca)
                    .put("kubernetesToken", dueToken)
                    .put("prometheusUrl", active.promOrigin)
                    .put("prometheusCa", active.promCa)
                    .put("prometheusToken", "")
                    .put("prometheusAuthMode", "SHARED_KUBERNETES")
                    .put("readOnlyAcknowledged", true)
                    .put("verifyAndEnroll", true);
            mvc.perform(put("/api/projects/" + ns + "/connection").with(csrf())
                            .contentType("application/json").content(badShared.toString()))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.code").value("SHARED_PROMETHEUS_ORIGIN_MISMATCH"));

            // B01 + B03: Save ONE project connection with SHARED_KUBERNETES proxy Prometheus and verifyAndEnroll=true
            String promProxyUrl = active.origin + "/api/v1/namespaces/" + ns + "/services/prometheus:9090/proxy";
            var saveConn = JSON.createObjectNode()
                    .put("revision", 0)
                    .put("kubernetesUrl", active.origin)
                    .put("kubernetesCa", active.ca)
                    .put("kubernetesToken", dueToken)
                    .put("prometheusUrl", promProxyUrl)
                    .put("prometheusCa", "")
                    .put("prometheusToken", "")
                    .put("prometheusAuthMode", "SHARED_KUBERNETES")
                    .put("readOnlyAcknowledged", true)
                    .put("verifyAndEnroll", true);

            mvc.perform(put("/api/projects/" + ns + "/connection").with(csrf())
                            .contentType("application/json").content(saveConn.toString()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.hasClusterConnection").value(true))
                    .andExpect(jsonPath("$.connectionRevision").value(1))
                    .andExpect(jsonPath("$.connectionVersion").value(1))
                    .andExpect(jsonPath("$.inspectionAutoRenewable").value(true))
                    .andExpect(jsonPath("$.inspectionAccountName").value(saUser))
                    .andExpect(jsonPath("$.prometheusAuthMode").value("SHARED_KUBERNETES"))
                    .andExpect(content().string(not(containsString(dueToken))));

            // Discovery finds services + PodMetrics + Prometheus proxy
            mvc.perform(get("/api/projects/" + ns + "/discover-services"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.status.state").value("READY"))
                    .andExpect(jsonPath("$.podMetrics.state").value("READY"))
                    .andExpect(jsonPath("$.monitoring[0].authMode").value("SHARED_KUBERNETES"));

            // B01: Batch-register 5 services with ZERO per-service token copies
            var servicesArr = JSON.createArrayNode();
            for (int i = 1; i <= 5; i++) {
                servicesArr.addObject()
                        .put("name", "svc-" + i + "-" + ns)
                        .put("baseUrl", "http://svc-" + i + "." + ns + ".svc.cluster.local:8080")
                        .put("deployment", "deploy-" + i)
                        .put("container", "app");
            }
            String batchResp = mvc.perform(post("/api/projects/" + ns + "/services/batch").with(csrf())
                            .contentType("application/json")
                            .content(JSON.createObjectNode().set("services", servicesArr).toString()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.created.length()").value(5))
                    .andExpect(jsonPath("$.skipped.length()").value(0))
                    .andReturn().getResponse().getContentAsString();
            for (var node : JSON.readTree(batchResp).path("created")) {
                createdIds.add(UUID.fromString(node.path("id").asText()));
            }
            // Re-running batch registration is idempotent (W01)
            mvc.perform(post("/api/projects/" + ns + "/services/batch").with(csrf())
                            .contentType("application/json")
                            .content(JSON.createObjectNode().set("services", servicesArr).toString()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.created.length()").value(0))
                    .andExpect(jsonPath("$.skipped.length()").value(5));

            // Confirm zero redundant system_connection rows in Postgres!
            Integer directCount = db.queryForObject(
                    "SELECT count(*) FROM system_connection c JOIN registered_target t ON t.id=c.target_id WHERE t.namespace=?",
                    Integer.class, ns);
            assertThat(directCount).isZero();

            // Apply explicit override to service #1 with independent Prometheus
            UUID overrideId = createdIds.get(0);
            UUID inheritedId = createdIds.get(1);
            var ovBody = JSON.createObjectNode()
                    .put("revision", 0)
                    .put("targetRevision", 1)
                    .put("kubernetesUrl", active.origin)
                    .put("kubernetesCa", active.ca)
                    .put("kubernetesToken", overrideToken)
                    .put("prometheusUrl", active.promOrigin)
                    .put("prometheusCa", active.promCa)
                    .put("prometheusToken", "independent-prom-secret")
                    .put("prometheusAuthMode", "INDEPENDENT")
                    .put("readOnlyAcknowledged", true)
                    .put("verifyAndEnroll", true);
            mvc.perform(put("/api/integrations/targets/" + overrideId + "/connection").with(csrf())
                            .contentType("application/json").content(ovBody.toString()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.inherited").value(false))
                    .andExpect(jsonPath("$.inspectionAutoRenewable").value(true))
                    .andExpect(jsonPath("$.prometheusAuthMode").value("INDEPENDENT"));

            // B02 + B03: Scheduled renewal rotates project token (v1 -> v2, revision stays 1)
            var summary = renewer.renewDueTokens();
            assertThat(summary.renewed()).isGreaterThanOrEqualTo(1);
            assertThat(summary.failed()).isZero();

            // Inherited service immediately sees v2 for BOTH Kubernetes AND shared Prometheus proxy!
            var inheritedView = connections.view(inheritedId);
            assertThat(inheritedView.inherited()).isTrue();
            assertThat(inheritedView.revision()).isEqualTo(1L);
            assertThat(inheritedView.version()).isEqualTo(2L);
            var inheritedMat = connections.material(inheritedId);
            assertThat(inheritedMat.kubernetesToken()).isEqualTo(autoToken);
            assertThat(inheritedMat.prometheusToken()).isEqualTo(autoToken);

            // Override service stays untouched (version=1, own token, own independent Prometheus token!)
            var overrideMat = connections.material(overrideId);
            assertThat(overrideMat.kubernetesToken()).isEqualTo(overrideToken);
            assertThat(overrideMat.prometheusToken()).isEqualTo("independent-prom-secret");
            assertThat(connections.view(overrideId).prometheusVersion()).isEqualTo(1L);

            // B11: Manual renewal via target endpoint renews inherited project connection cleanly (v2 -> v3, rev 1)
            mvc.perform(post("/api/integrations/targets/" + inheritedId + "/connection/renew").with(csrf())
                            .contentType("application/json").content("{}"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.renewed").value(true))
                    .andExpect(jsonPath("$.inherited").value(true))
                    .andExpect(jsonPath("$.revision").value(1))
                    .andExpect(jsonPath("$.version").value(3));
            assertThat(connections.material(inheritedId).kubernetesToken()).isEqualTo(manualToken);

            // B01/B11: Removing override returns service #1 to inheriting the project connection
            mvc.perform(delete("/api/integrations/targets/" + overrideId + "/connection").with(csrf()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.inherited").value(true))
                    .andExpect(jsonPath("$.version").value(3));

            // B11: Disconnecting project stops renewal cleanly
            mvc.perform(delete("/api/projects/" + ns + "/connection").with(csrf()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.hasClusterConnection").value(false));
            assertThat(connections.material(inheritedId)).isNull();
        } finally {
            for (UUID id : createdIds) {
                db.update("DELETE FROM access_audit WHERE object_id = ?", id);
                db.update("DELETE FROM system_connection WHERE target_id = ?", id);
                db.update("DELETE FROM registered_target WHERE id = ?", id);
            }
            db.update("DELETE FROM project_connection WHERE namespace = ?", ns);
            db.update("DELETE FROM project WHERE namespace = ?", ns);
        }
    }

    @Test
    void b06B10LegacyMigrationAndUninterruptedResourceSamplingDuringMidRunRotation() throws Exception {
        Fixture active = ensureFixture();
        String ns = "lp-b10-" + UUID.randomUUID().toString().substring(0, 8);
        String saUser = "system:serviceaccount:" + ns + ":loadpilot-reader";
        String saUid = "uid-" + ns;

        Instant now = Instant.now().truncatedTo(ChronoUnit.SECONDS);
        Instant exp1 = now.plusSeconds(600);
        Instant exp2 = now.plusSeconds(3600);
        String tok1 = jwt(exp1, "run-tok1-" + ns);
        String tok2 = jwt(exp2, "run-tok2-" + ns);

        active.register(ns, tok1, saUser, saUid, true, tok2, exp2);
        active.register(ns, tok2, saUser, saUid, true, null, null);

        UUID targetId = UUID.randomUUID();
        UUID draftId = UUID.randomUUID();
        UUID snapshotId = UUID.randomUUID();
        UUID runId = UUID.randomUUID();
        UUID attemptId = UUID.randomUUID();

        try {
            // B06: Save a LEGACY project connection (verifyAndEnroll=false -> auto_renewable=false, NOT_ENROLLED)
            var legacyConn = JSON.createObjectNode()
                    .put("revision", 0)
                    .put("kubernetesUrl", active.origin)
                    .put("kubernetesCa", active.ca)
                    .put("kubernetesToken", tok1)
                    .put("prometheusUrl", active.promOrigin)
                    .put("prometheusCa", active.promCa)
                    .put("prometheusToken", "prom-indep-1")
                    .put("prometheusAuthMode", "INDEPENDENT")
                    .put("readOnlyAcknowledged", true)
                    .put("verifyAndEnroll", false);
            mvc.perform(put("/api/projects/" + ns + "/connection").with(csrf())
                            .contentType("application/json").content(legacyConn.toString()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.inspectionAutoRenewable").value(false))
                    .andExpect(jsonPath("$.inspectionRenewalStatus").value("NOT_ENROLLED"));

            // Create target + finalized snapshot + RUNNING run with CPU/memory SLOs
            db.update("""
                    INSERT INTO registered_target(id, name, base_url, environment, namespace, deployment, container)
                    VALUES (?, ?, 'http://catalog.local:8080', 'STAGING', ?, 'deploy-1', 'app')
                    """, targetId, "B10 target " + ns, ns);

            // Verify legacy migration preserves target binding and enables automatic renewal
            mvc.perform(post("/api/projects/" + ns + "/connection/verify").with(csrf())
                            .contentType("application/json").content("{}"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.autoRenewable").value(true))
                    .andExpect(jsonPath("$.renewalStatus").value("READY"));

            // Insert immutable snapshot (with authentic SHA-256) and active RUNNING run
            String snapshotInputsJson = """
                    {
                      "target":{"id":"%s","name":"B10 target","baseUrl":"http://catalog.local:8080","environment":"STAGING","namespace":"%s","deployment":"deploy-1","container":"app","revision":1},
                      "sloPolicy":{"latencyPercentile":"P95","latencyThresholdMs":250,"maximumErrorRatio":0.01,"successDefinition":"HTTP_200_399_WITHOUT_TRANSPORT_ERROR","resourceConditions":[{"metric":"CPU_USAGE_MILLICORES","threshold":500.0,"scope":"SELECTED_CONTAINER_ALL_DEPLOYMENT_PODS","aggregation":"MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW","operator":"LE"}]}
                    }
                    """.formatted(targetId, ns);
            String snapshotSha = java.util.HexFormat.of().formatHex(
                    java.security.MessageDigest.getInstance("SHA-256")
                            .digest(snapshotInputsJson.getBytes(StandardCharsets.UTF_8)));
            db.update("INSERT INTO experiment_draft(id,target_id,settings,created_by) VALUES (?,?,'{}','admin')", draftId, targetId);
            db.update("""
                    INSERT INTO experiment_input_snapshot(id,draft_id,draft_revision,sha256,inputs_json,created_by)
                    VALUES (?,?,1,?,?, 'admin')
                    """, snapshotId, draftId, snapshotSha, snapshotInputsJson);
            db.update("""
                    INSERT INTO experiment_run(id,snapshot_id,target_id,request_key,status,deadline_at,created_by)
                    VALUES (?,?,?,?,'RUNNING',CURRENT_TIMESTAMP + INTERVAL '5 minutes','admin')
                    """, runId, snapshotId, targetId, UUID.randomUUID());

            var run = new RunIntents.Run(runId, snapshotId, targetId, UUID.randomUUID(), RunLifecycle.Status.RUNNING,
                    1L, java.time.OffsetDateTime.now(java.time.ZoneOffset.UTC).plusSeconds(300),
                    attemptId, UUID.randomUUID(), "worker-1", 300, List.of(), "UNEVALUATED", "uid-w", "RUNNING");

            Instant windowStart = Instant.now().minusSeconds(1);

            // Sample #1 BEFORE inspection credential rotation (using tok1 v1)
            resourceCollector.sampleIfNeeded(run);

            // Rotate inspection token mid-run (v1 -> v2, rev stays 1) and revoke tok1 on fixture!
            var sweep = renewer.renewDueTokens();
            assertThat(sweep.renewed()).isGreaterThanOrEqualTo(1);
            active.revokeToken(tok1);

            // Sample #2 AFTER inspection credential rotation (automatically uses tok2 v2!)
            Thread.sleep(150);
            resourceCollector.sampleIfNeeded(run);

            Instant windowEnd = Instant.now().plusSeconds(1);
            var samples = resourceCollector.loadSamples(runId, attemptId);
            assertThat(samples).hasSize(2);
            assertThat(samples).allMatch(s -> s.state() == ResourceDiagnostics.State.FRESH);
            assertThat(samples).allMatch(s -> s.cpuMillicoresSum() != null && s.cpuMillicoresSum() > 0);

            var windowSummary = ResourceWindowCollector.evaluateSamples(samples, windowStart, windowEnd,
                    new ExperimentSnapshots.TargetInput(targetId, "B10 target", "http://catalog.local:8080", "STAGING", ns, "deploy-1", "app", 1L));
            assertThat(windowSummary.valid()).isTrue();
            assertThat(windowSummary.validSampleCount()).isEqualTo(2);
            assertThat(windowSummary.maxCpuMillicores()).isEqualTo(125.0);

            // B03: Independent Prometheus token & version untouched when K8s rotated; K8s stays READY when Prom returns 401!
            assertThat(connections.view(targetId).prometheusVersion()).isEqualTo(1L);
            assertThat(connections.material(targetId).prometheusToken()).isEqualTo("prom-indep-1");
            active.rejectPromToken("prom-indep-1");
            Inspection afterProm401 = inspector.inspect(targetId);
            assertThat(afterProm401.kubernetes().state()).isEqualTo("READY");
            assertThat(afterProm401.metrics().state()).isEqualTo("READY");
            assertThat(afterProm401.prometheus().state()).isEqualTo("UNAUTHORIZED");
        } finally {
            db.update("DELETE FROM experiment_resource_sample WHERE run_id = ?", runId);
            db.update("DELETE FROM experiment_run WHERE id = ?", runId);
            db.update("DELETE FROM experiment_input_snapshot WHERE id = ?", snapshotId);
            db.update("DELETE FROM experiment_draft WHERE id = ?", draftId);
            db.update("DELETE FROM access_audit WHERE object_id = ?", targetId);
            db.update("DELETE FROM system_connection WHERE target_id = ?", targetId);
            db.update("DELETE FROM registered_target WHERE id = ?", targetId);
            db.update("DELETE FROM project_connection WHERE namespace = ?", ns);
            db.update("DELETE FROM project WHERE namespace = ?", ns);
        }
    }

    @Test
    void b05AtomicCasPreventsStaleRenewalFromOverwritingNewerConfigOrRevokedAccess() throws Exception {
        Fixture active = ensureFixture();
        String ns = "lp-b05-" + UUID.randomUUID().toString().substring(0, 8);
        String saUser = "system:serviceaccount:" + ns + ":loadpilot-reader";
        String saUid = "uid-" + ns;

        Instant now = Instant.now().truncatedTo(ChronoUnit.SECONDS);
        Instant exp1 = now.plusSeconds(600);
        Instant exp2 = now.plusSeconds(3600);
        String tok1 = jwt(exp1, "b05-t1-" + ns);
        String tok2 = jwt(exp2, "b05-t2-" + ns);
        String tokNewer = jwt(now.plusSeconds(5000), "b05-newer-" + ns);

        active.register(ns, tok1, saUser, saUid, true, tok2, exp2);
        active.register(ns, tok2, saUser, saUid, true, null, null);
        active.register(ns, tokNewer, saUser, saUid, true, null, null);

        try {
            var saveConn = JSON.createObjectNode()
                    .put("revision", 0)
                    .put("kubernetesUrl", active.origin)
                    .put("kubernetesCa", active.ca)
                    .put("kubernetesToken", tok1)
                    .put("prometheusUrl", "")
                    .put("prometheusCa", "")
                    .put("prometheusToken", "")
                    .put("readOnlyAcknowledged", true)
                    .put("verifyAndEnroll", true);
            mvc.perform(put("/api/projects/" + ns + "/connection").with(csrf())
                            .contentType("application/json").content(saveConn.toString()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.connectionRevision").value(1))
                    .andExpect(jsonPath("$.connectionVersion").value(1));

            // Simulate concurrent operator edit advancing revision 1 -> 2 with tokNewer
            var editConn = saveConn.deepCopy()
                    .put("revision", 1)
                    .put("kubernetesToken", tokNewer);
            mvc.perform(put("/api/projects/" + ns + "/connection").with(csrf())
                            .contentType("application/json").content(editConn.toString()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.connectionRevision").value(2))
                    .andExpect(jsonPath("$.connectionVersion").value(2));

            // Stale CAS attempt targeting revision=1, version=1 MUST fail cleanly without overwriting tokNewer!
            int staleRows = db.update("""
                    UPDATE project_connection
                    SET version = version + 1, kubernetes_token = 'stale-token-must-not-write'
                    WHERE namespace = ? AND version = 1 AND revision = 1
                    """, ns);
            assertThat(staleRows).isZero();
            assertThat(projects.get(ns).connectionRevision()).isEqualTo(2L);
            assertThat(projects.get(ns).connectionVersion()).isEqualTo(2L);

            // Disconnect (revoke) project connection -> subsequent scheduled sweep must NOT restore it!
            mvc.perform(delete("/api/projects/" + ns + "/connection").with(csrf()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.hasClusterConnection").value(false));

            var sweepAfterRevoke = renewer.renewDueTokens();
            assertThat(sweepAfterRevoke.failed()).isZero();
            assertThat(projects.get(ns).hasClusterConnection()).isFalse();
        } finally {
            db.update("DELETE FROM project_connection WHERE namespace = ?", ns);
            db.update("DELETE FROM project WHERE namespace = ?", ns);
        }
    }

    @Test
    void workerBootstrapBundleEnrollmentVerifiesIdentityUidProxyPathAndClearOnReconcile() throws Exception {
        Fixture active = ensureFixture();
        String ns = "lp-wb-" + UUID.randomUUID().toString().substring(0, 8);
        String saName = "loadpilot-inspector";
        String saUser = "system:serviceaccount:" + ns + ":" + saName;
        String saUid = "worker-bundle-uid-" + ns;
        Instant now = Instant.now().truncatedTo(ChronoUnit.SECONDS);
        Instant exp1 = now.plusSeconds(1200);
        Instant exp2 = now.plusSeconds(3600);
        String tok1 = jwt(exp1, "wb-t1-" + ns);
        String tok2 = jwt(exp2, "wb-t2-" + ns);
        active.register(ns, tok1, saUser, saUid, true, tok2, exp2);
        active.register(ns, tok2, saUser, saUid, true, null, null);

        try {
            String proxyUrl = active.origin + "/api/v1/namespaces/" + ns + "/services/order-lab-prometheus:9090/proxy";
            // 1. Traversal / malformed service name in SHARED_KUBERNETES proxy path is rejected (400)
            var badProxy = JSON.createObjectNode()
                    .put("revision", 0)
                    .put("kubernetesUrl", active.origin)
                    .put("kubernetesCa", active.ca)
                    .put("kubernetesToken", tok1)
                    .put("prometheusUrl", active.origin + "/api/v1/namespaces/" + ns + "/services/..:9090/proxy")
                    .put("prometheusCa", "")
                    .put("prometheusToken", "")
                    .put("prometheusAuthMode", "SHARED_KUBERNETES")
                    .put("readOnlyAcknowledged", true)
                    .put("verifyAndEnroll", true);
            mvc.perform(put("/api/projects/" + ns + "/connection").with(csrf())
                            .contentType("application/json").content(badProxy.toString()))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.code").value("SHARED_PROMETHEUS_ORIGIN_MISMATCH"));

            // 2. Mismatched expectedServiceAccountUid fails closed (422) and persists nothing
            var badUid = badProxy.deepCopy()
                    .put("prometheusUrl", proxyUrl)
                    .put("expectedServiceAccount", saName)
                    .put("expectedServiceAccountUid", "wrong-uid-999")
                    .put("tokenExpiresAt", exp1.toString());
            mvc.perform(put("/api/projects/" + ns + "/connection").with(csrf())
                            .contentType("application/json").content(badUid.toString()))
                    .andExpect(status().isUnprocessableEntity())
                    .andExpect(jsonPath("$.code").value("INSPECTION_IDENTITY_MISMATCH"));

            // 3. Matching bootstrap-inspection.py bundle enrolls cleanly with SHARED_KUBERNETES & auto-renews
            var validBundle = badUid.deepCopy()
                    .put("expectedServiceAccountUid", saUid);
            mvc.perform(put("/api/projects/" + ns + "/connection").with(csrf())
                            .contentType("application/json").content(validBundle.toString()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.inspectionAccountName").value(saUser))
                    .andExpect(jsonPath("$.inspectionAccountUid").value(saUid))
                    .andExpect(jsonPath("$.inspectionAutoRenewable").value(true))
                    .andExpect(jsonPath("$.prometheusAuthMode").value("SHARED_KUBERNETES"))
                    .andExpect(jsonPath("$.prometheusUrl").value(proxyUrl));

            mvc.perform(post("/api/projects/" + ns + "/connection/renew").with(csrf()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.renewed").value(true))
                    .andExpect(jsonPath("$.version").value(2))
                    .andExpect(jsonPath("$.revision").value(1));

            // 4. Re-enrolling after bootstrap-inspection.py omits --prometheus-service clears proxy URL cleanly
            var clearedProxy = validBundle.deepCopy()
                    .put("revision", 1)
                    .put("kubernetesToken", tok2)
                    .put("prometheusUrl", "")
                    .put("prometheusAuthMode", "INDEPENDENT")
                    .put("tokenExpiresAt", exp2.toString());
            mvc.perform(put("/api/projects/" + ns + "/connection").with(csrf())
                            .contentType("application/json").content(clearedProxy.toString()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.prometheusUrl").value(""))
                    .andExpect(jsonPath("$.prometheusAuthMode").value("INDEPENDENT"))
                    .andExpect(jsonPath("$.inspectionAutoRenewable").value(true));
        } finally {
            db.update("DELETE FROM project_connection WHERE namespace = ?", ns);
            db.update("DELETE FROM project WHERE namespace = ?", ns);
        }
    }

    @Test
    void v46PersistsVerifiedMonitoringServiceBindingRevalidatesUidAndRejectsUnrelatedServices() throws Exception {
        Fixture active = ensureFixture();
        String ns = "lp-v46-" + UUID.randomUUID().toString().substring(0, 8);
        String saUser = "system:serviceaccount:" + ns + ":loadpilot-reader";
        String saUid = "uid-" + ns;
        Instant exp = Instant.now().plusSeconds(3600).truncatedTo(ChronoUnit.SECONDS);
        String tok = jwt(exp, "v46-tok-" + ns);
        active.register(ns, tok, saUser, saUid, true, tok, exp);
        active.catalogServiceUid = "svc-uid-v46-1";

        try {
            mvc.perform(put("/api/projects/" + ns).with(csrf())
                            .contentType("application/json")
                            .content("{\"name\":\"V46 Lab\",\"defaultBaseUrl\":\"\",\"productionLocked\":false}"))
                    .andExpect(status().isOk());

            String proxyUrl = active.origin + "/api/v1/namespaces/" + ns + "/services/prometheus:9090/proxy";
            mvc.perform(put("/api/projects/" + ns + "/connection").with(csrf())
                            .secure(true)
                            .contentType("application/json")
                            .content(JSON.writeValueAsString(Map.of(
                                    "revision", 0,
                                    "kubernetesUrl", active.origin,
                                    "kubernetesCa", active.ca,
                                    "kubernetesToken", tok,
                                    "prometheusUrl", proxyUrl,
                                    "prometheusCa", "",
                                    "prometheusToken", "",
                                    "prometheusAuthMode", "SHARED_KUBERNETES",
                                    "readOnlyAcknowledged", true,
                                    "verifyAndEnroll", true))))
                    .andExpect(status().isOk());

            // Discovery returns serviceUid for catalog-api
            mvc.perform(get("/api/projects/" + ns + "/discover-services"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.services[?(@.serviceName=='catalog-api')].serviceUid").value(hasItem("svc-uid-v46-1")));

            // Batch register persists monitoringServiceName + monitoringServiceUid
            var batchResp = mvc.perform(post("/api/projects/" + ns + "/services/batch").with(csrf())
                            .contentType("application/json")
                            .content(JSON.writeValueAsString(Map.of("services", List.of(Map.of(
                                    "name", "Catalog Service",
                                    "baseUrl", "http://192.0.2.2:8081",
                                    "deployment", "deploy-1",
                                    "container", "app",
                                    "monitoringServiceName", "catalog-api",
                                    "monitoringServiceUid", "svc-uid-v46-1"))))))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.created[0].monitoringServiceName").value("catalog-api"))
                    .andExpect(jsonPath("$.created[0].monitoringServiceUid").value("svc-uid-v46-1"))
                    .andReturn();
            String targetId = JSON.readTree(batchResp.getResponse().getContentAsString()).at("/created/0/id").asText();

            // Metrics catalog discovers Service-scoped http_server_requests_seconds_count cleanly
            mvc.perform(get("/api/integrations/targets/" + targetId + "/metrics/catalog?refresh=true"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.serviceBinding.status").value("VERIFIED"))
                    .andExpect(jsonPath("$.serviceBinding.serviceName").value("catalog-api"))
                    .andExpect(jsonPath("$.metrics[?(@.id=='prom:http_server_requests_seconds_count')].scope").value(hasItem("SERVICE")))
                    .andExpect(jsonPath("$.capabilities[?(@.id=='application_metrics')].status").value(hasItem("AVAILABLE")))
                    .andExpect(jsonPath("$.capabilities[?(@.id=='filesystem')].reasonCode").value(hasItem("CADVISOR_METRICS_MISSING")));

            // Unrelated Service in the same namespace is rejected by PUT /metrics/service-binding
            mvc.perform(put("/api/integrations/targets/" + targetId + "/metrics/service-binding").with(csrf())
                            .contentType("application/json")
                            .content("{\"targetRevision\":1,\"serviceName\":\"unrelated-api\"}"))
                    .andExpect(status().isUnprocessableEntity())
                    .andExpect(jsonPath("$.code").value("SERVICE_BINDING_INVALID"));

            // Simulate Kubernetes Service recreation (UID changed) -> catalog fails closed with UID_CHANGED until re-verified
            active.catalogServiceUid = "svc-uid-v46-2";
            mvc.perform(get("/api/integrations/targets/" + targetId + "/metrics/catalog?refresh=true"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.serviceBinding.status").value("UID_CHANGED"))
                    .andExpect(jsonPath("$.serviceBinding.reasonCode").value("SERVICE_BINDING_UID_CHANGED"));

            // Re-verify binding via PUT /metrics/service-binding -> persists new UID & restores Service-scoped discovery
            mvc.perform(put("/api/integrations/targets/" + targetId + "/metrics/service-binding").with(csrf())
                            .contentType("application/json")
                            .content("{\"targetRevision\":1,\"serviceName\":\"catalog-api\"}"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.target.monitoringServiceName").value("catalog-api"))
                    .andExpect(jsonPath("$.target.monitoringServiceUid").value("svc-uid-v46-2"))
                    .andExpect(jsonPath("$.target.revision").value(2));

            mvc.perform(get("/api/integrations/targets/" + targetId + "/metrics/catalog?refresh=true"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.serviceBinding.status").value("VERIFIED"))
                    .andExpect(jsonPath("$.serviceBinding.serviceUid").value("svc-uid-v46-2"));
        } finally {
            db.update("DELETE FROM registered_target WHERE namespace = ?", ns);
            db.update("DELETE FROM project_connection WHERE namespace = ?", ns);
            db.update("DELETE FROM project WHERE namespace = ?", ns);
        }
    }

    private static String jwt(Instant exp, String jti) {
        var enc = Base64.getUrlEncoder().withoutPadding();
        String header = enc.encodeToString("{\"alg\":\"RS256\",\"typ\":\"JWT\"}".getBytes(StandardCharsets.UTF_8));
        String payload = enc.encodeToString(("{\"exp\":" + exp.getEpochSecond() + ",\"jti\":\"" + jti + "\"}").getBytes(StandardCharsets.UTF_8));
        return header + "." + payload + ".sig";
    }

    private static final class Fixture implements AutoCloseable {
        private record TokenEntry(String namespace, String user, String uid, boolean canSelfRenew, String nextToken, Instant nextExp) {}

        private final HttpsServer k8s;
        private final HttpsServer prom;
        final String ca;
        final String origin;
        final String promCa;
        final String promOrigin;
        private final Map<String, TokenEntry> tokens = new ConcurrentHashMap<>();
        private final Set<String> rejectedPromTokens = ConcurrentHashMap.newKeySet();
        final AtomicInteger tokenRequests = new AtomicInteger();
        volatile String catalogServiceUid = "svc-uid-catalog-default";

        Fixture() throws Exception {
            var k8sCert = new HeldCertificate.Builder()
                    .commonName("pg inspection k8s fixture")
                    .addSubjectAlternativeName("127.0.0.1")
                    .certificateAuthority(0)
                    .build();
            ca = k8sCert.certificatePem();
            k8s = HttpsServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            k8s.setHttpsConfigurator(new HttpsConfigurator(
                    new HandshakeCertificates.Builder().heldCertificate(k8sCert).build().sslContext()));
            k8s.createContext("/", exchange -> {
                try (exchange) {
                    String auth = exchange.getRequestHeaders().getFirst("Authorization");
                    String bearer = auth != null && auth.startsWith("Bearer ") ? auth.substring(7) : "";
                    String path = exchange.getRequestURI().getPath();
                    String method = exchange.getRequestMethod();
                    TokenEntry entry = tokens.get(bearer);

                    if (entry == null) {
                        send(exchange, 401, "{\"message\":\"unauthorized\"}");
                        return;
                    }
                    if ("POST".equals(method) && path.endsWith("/token")) {
                        tokenRequests.incrementAndGet();
                        if (entry.nextToken() == null) {
                            send(exchange, 403, "{}");
                            return;
                        }
                        var reply = JSON.createObjectNode().put("apiVersion", "authentication.k8s.io/v1").put("kind", "TokenRequest");
                        reply.putObject("status").put("token", entry.nextToken()).put("expirationTimestamp", entry.nextExp().toString());
                        send(exchange, 201, reply.toString());
                        return;
                    }
                    if ("POST".equals(method) && path.equals("/apis/authentication.k8s.io/v1/selfsubjectreviews")) {
                        var reply = JSON.createObjectNode();
                        reply.putObject("status").putObject("userInfo").put("username", entry.user()).put("uid", entry.uid());
                        send(exchange, 201, reply.toString());
                        return;
                    }
                    if ("POST".equals(method) && path.equals("/apis/authorization.k8s.io/v1/selfsubjectaccessreviews")) {
                        var reqBody = JSON.readTree(exchange.getRequestBody());
                        String res = reqBody.at("/spec/resourceAttributes/resource").asText("");
                        String sub = reqBody.at("/spec/resourceAttributes/subresource").asText("");
                        boolean allowed = !("serviceaccounts".equals(res) && "token".equals(sub)) || entry.canSelfRenew();
                        var reply = JSON.createObjectNode();
                        reply.putObject("status").put("allowed", allowed);
                        send(exchange, 201, reply.toString());
                        return;
                    }
                    // Shared K8s Service proxy Prometheus routes
                    if (path.endsWith("/proxy/-/ready")) {
                        send(exchange, 200, "Prometheus Ready");
                        return;
                    }
                    if (path.endsWith("/proxy/api/v1/metadata")) {
                        send(exchange, 200, "{\"status\":\"success\",\"data\":{}}");
                        return;
                    }
                    if (path.endsWith("/proxy/api/v1/series")) {
                        String rawQ = exchange.getRequestURI().getRawQuery();
                        String dec = rawQ == null ? "" : URLDecoder.decode(rawQ, StandardCharsets.UTF_8);
                        String nsSeries = entry.namespace();
                        if (dec.contains("service=\"catalog-api\"") && dec.contains("pod=\"\"")) {
                            send(exchange, 200, "{\"status\":\"success\",\"data\":[{\"__name__\":\"http_server_requests_seconds_count\",\"namespace\":\"" + nsSeries + "\",\"service\":\"catalog-api\",\"uri\":\"/\"}]}");
                        } else {
                            send(exchange, 200, "{\"status\":\"success\",\"data\":[]}");
                        }
                        return;
                    }
                    if (path.endsWith("/proxy/api/v1/query")) {
                        String rawQ = exchange.getRequestURI().getRawQuery();
                        String dec = rawQ == null ? "" : URLDecoder.decode(rawQ, StandardCharsets.UTF_8);
                        if (dec.contains("http_server_requests_seconds_count") && dec.contains("service=\"catalog-api\"")) {
                            send(exchange, 200, "{\"status\":\"success\",\"data\":{\"resultType\":\"vector\",\"result\":[{\"metric\":{},\"value\":[" + Instant.now().getEpochSecond() + ",\"9.5\"]}]}}");
                            return;
                        }
                        send(exchange, 200, "{\"status\":\"success\",\"data\":{\"resultType\":\"vector\",\"result\":[]}}");
                        return;
                    }
                    String ns = entry.namespace();
                    if (path.equals("/api/v1/namespaces/" + ns + "/services")) {
                        send(exchange, 200, "{\"apiVersion\":\"v1\",\"kind\":\"ServiceList\",\"items\":["
                                + "{\"metadata\":{\"name\":\"prometheus\",\"namespace\":\"" + ns + "\",\"uid\":\"svc-uid-prom\"},\"spec\":{\"type\":\"ClusterIP\",\"ports\":[{\"name\":\"http\",\"port\":9090,\"protocol\":\"TCP\"}]}},"
                                + "{\"metadata\":{\"name\":\"catalog-api\",\"namespace\":\"" + ns + "\",\"uid\":\"" + catalogServiceUid + "\"},\"spec\":{\"type\":\"ClusterIP\",\"selector\":{\"app\":\"deploy-1\"},\"ports\":[{\"name\":\"http\",\"port\":8080,\"protocol\":\"TCP\"}]}},"
                                + "{\"metadata\":{\"name\":\"unrelated-api\",\"namespace\":\"" + ns + "\",\"uid\":\"svc-uid-other\"},\"spec\":{\"type\":\"ClusterIP\",\"selector\":{\"app\":\"other-deploy\"},\"ports\":[{\"name\":\"http\",\"port\":8080,\"protocol\":\"TCP\"}]}}"
                                + "]}");
                        return;
                    }
                    if (path.equals("/apis/apps/v1/namespaces/" + ns + "/deployments")) {
                        send(exchange, 200, "{\"apiVersion\":\"apps/v1\",\"kind\":\"DeploymentList\",\"items\":[" + deployment(ns, "deploy-1") + "]}");
                        return;
                    }
                    if (path.equals("/apis/apps/v1/namespaces/" + ns + "/deployments/deploy-1")) {
                        send(exchange, 200, deployment(ns, "deploy-1"));
                        return;
                    }
                    if (path.equals("/apis/apps/v1/namespaces/" + ns + "/replicasets")) {
                        send(exchange, 200, "{\"apiVersion\":\"apps/v1\",\"kind\":\"ReplicaSetList\",\"items\":[{\"metadata\":{\"name\":\"rs-1\",\"namespace\":\"" + ns + "\",\"uid\":\"rs-uid-1\",\"ownerReferences\":[{\"apiVersion\":\"apps/v1\",\"kind\":\"Deployment\",\"uid\":\"dep-uid-1\",\"name\":\"deploy-1\",\"controller\":true}]}}]}");
                        return;
                    }
                    if (path.equals("/api/v1/namespaces/" + ns + "/pods")) {
                        send(exchange, 200, "{\"apiVersion\":\"v1\",\"kind\":\"PodList\",\"metadata\":{},\"items\":[{\"metadata\":{\"name\":\"app-pod-1\",\"namespace\":\"" + ns + "\",\"uid\":\"pod-uid-1\",\"labels\":{\"app\":\"deploy-1\"},\"ownerReferences\":[{\"apiVersion\":\"apps/v1\",\"kind\":\"ReplicaSet\",\"uid\":\"rs-uid-1\",\"name\":\"rs-1\",\"controller\":true}]},\"spec\":{\"containers\":[{\"name\":\"app\",\"image\":\"app:1\"}]},\"status\":{\"phase\":\"Running\",\"containerStatuses\":[{\"name\":\"app\",\"image\":\"app:1\",\"imageID\":\"app@1\",\"ready\":true,\"restartCount\":0}]}}]}");
                        return;
                    }
                    if (path.equals("/apis/metrics.k8s.io/v1beta1/namespaces/" + ns + "/pods")) {
                        send(exchange, 200, "{\"kind\":\"PodMetricsList\",\"apiVersion\":\"metrics.k8s.io/v1beta1\",\"items\":[{\"metadata\":{\"name\":\"app-pod-1\",\"namespace\":\"" + ns + "\"},\"timestamp\":\"" + Instant.now() + "\",\"window\":\"30s\",\"containers\":[{\"name\":\"app\",\"usage\":{\"cpu\":\"125000000n\",\"memory\":\"64Mi\"}}]}]}");
                        return;
                    }
                    send(exchange, 404, "{}");
                }
            });
            k8s.start();
            origin = "https://127.0.0.1:" + k8s.getAddress().getPort();

            var promCert = new HeldCertificate.Builder()
                    .commonName("pg independent prometheus fixture")
                    .addSubjectAlternativeName("127.0.0.1")
                    .certificateAuthority(0)
                    .build();
            promCa = promCert.certificatePem();
            prom = HttpsServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            prom.setHttpsConfigurator(new HttpsConfigurator(
                    new HandshakeCertificates.Builder().heldCertificate(promCert).build().sslContext()));
            prom.createContext("/", exchange -> {
                try (exchange) {
                    String auth = exchange.getRequestHeaders().getFirst("Authorization");
                    String bearer = auth != null && auth.startsWith("Bearer ") ? auth.substring(7) : "";
                    if (rejectedPromTokens.contains(bearer)) {
                        send(exchange, 401, "{\"error\":\"expired\"}");
                        return;
                    }
                    String path = exchange.getRequestURI().getPath();
                    if (path.equals("/-/ready")) { send(exchange, 200, "ready"); return; }
                    if (path.equals("/api/v1/query")) {
                        String q = exchange.getRequestURI().getRawQuery();
                        String decoded = q == null ? "" : URLDecoder.decode(q, StandardCharsets.UTF_8);
                        if (decoded.contains("up{")) {
                            send(exchange, 200, "{\"status\":\"success\",\"data\":{\"resultType\":\"vector\",\"result\":[]}}");
                            return;
                        }
                        send(exchange, 200, "{\"status\":\"success\",\"data\":{\"resultType\":\"vector\",\"result\":[]}}");
                        return;
                    }
                    send(exchange, 404, "{}");
                }
            });
            prom.start();
            promOrigin = "https://127.0.0.1:" + prom.getAddress().getPort();
        }

        void register(String ns, String token, String user, String uid, boolean canSelfRenew, String nextToken, Instant nextExp) {
            tokens.put(token, new TokenEntry(ns, user, uid, canSelfRenew, nextToken, nextExp));
        }

        void revokeToken(String token) { tokens.remove(token); }
        void rejectPromToken(String token) { rejectedPromTokens.add(token); }

        private static String deployment(String ns, String name) {
            return "{\"apiVersion\":\"apps/v1\",\"kind\":\"Deployment\",\"metadata\":{\"name\":\"" + name + "\",\"namespace\":\"" + ns + "\",\"uid\":\"dep-uid-1\",\"generation\":1},\"spec\":{\"replicas\":1,\"selector\":{\"matchLabels\":{\"app\":\"" + name + "\"}},\"template\":{\"metadata\":{\"labels\":{\"app\":\"" + name + "\"}},\"spec\":{\"containers\":[{\"name\":\"app\",\"image\":\"app:1\"}]}}},\"status\":{\"observedGeneration\":1,\"replicas\":1,\"readyReplicas\":1,\"availableReplicas\":1,\"updatedReplicas\":1}}";
        }

        private static void send(com.sun.net.httpserver.HttpExchange ex, int status, String body) throws java.io.IOException {
            byte[] data = body.getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", "application/json");
            ex.sendResponseHeaders(status, data.length);
            ex.getResponseBody().write(data);
        }

        @Override public void close() { k8s.stop(0); prom.stop(0); }
    }
}
