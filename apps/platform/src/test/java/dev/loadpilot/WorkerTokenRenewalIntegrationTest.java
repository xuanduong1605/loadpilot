package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpsConfigurator;
import com.sun.net.httpserver.HttpsServer;
import dev.loadpilot.integrations.ConnectionStore;
import dev.loadpilot.integrations.ProjectStore;
import dev.loadpilot.integrations.WorkerConnections;
import dev.loadpilot.integrations.WorkerCredentialVerifier;
import dev.loadpilot.integrations.WorkerTokenRenewer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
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
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * Real PostgreSQL + TLS Kubernetes TokenRequest integration test covering scheduled and on-demand
 * worker token renewal without mocking ConnectionStore, ProjectStore, or WorkerCredentialVerifier.
 */
@SpringBootTest(properties = {
        "platform.username=admin",
        "platform.password=integration-test-password-123",
        "platform.connections.master-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        "platform.connections.allowed-addresses=127.0.0.1",
        "platform.execution.worker-token-renewal-enabled=false",
        "platform.execution.runtime-policy-json={\"namespace\":\"loadpilot-runners\",\"imageDigest\":\"example.invalid/k6@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"serviceAccount\":\"loadpilot-runner\",\"runtimeClass\":\"sandboxed\",\"temporaryStorageMiB\":32}",
        "spring.datasource.url=${TEST_DATABASE_URL:jdbc:postgresql://127.0.0.1:5432/loadpilot_test}",
        "spring.datasource.username=${TEST_DATABASE_USER:loadpilot_test}",
        "spring.datasource.password=${TEST_DATABASE_PASSWORD}"
})
@AutoConfigureMockMvc
@WithMockUser(username = "admin", roles = "OPERATOR")
class WorkerTokenRenewalIntegrationTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String RUNNER_NAMESPACE = "loadpilot-runners";
    private static final String CONTROLLER_SA = "loadpilot-controller";
    private static final String CONTROLLER_USER = "system:serviceaccount:" + RUNNER_NAMESPACE + ":" + CONTROLLER_SA;
    private static final String CONTROLLER_UID = "controller-uid-pg";
    private static final UUID TARGET_ID = UUID.randomUUID();

    private static Fixture fixture;

    private static synchronized Fixture ensureFixture() {
        if (fixture == null) {
            try {
                fixture = new Fixture();
            } catch (Exception failure) {
                throw new IllegalStateException("Could not start worker renewal HTTPS fixture.", failure);
            }
        }
        return fixture;
    }

    @DynamicPropertySource
    static void registerProperties(DynamicPropertyRegistry registry) {
        Fixture active = ensureFixture();
        registry.add("platform.connections.allowed-origins", () -> active.origin);
        registry.add("platform.execution.cluster-grants-json", () -> {
            try {
                return JSON.writeValueAsString(List.of(Map.of(
                        "targetId", TARGET_ID.toString(),
                        "connectionRevision", 1,
                        "origin", active.origin,
                        "addresses", List.of("127.0.0.1"),
                        "namespace", RUNNER_NAMESPACE,
                        "operations", List.of("READ", "STOP", "PREPARE", "METRICS", "ACTIVATE", "RECOVER", "RUNTIME", "PROBE_READ"))));
            } catch (Exception impossible) {
                throw new IllegalStateException(impossible);
            }
        });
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
    @Autowired WorkerConnections workers;
    @Autowired WorkerTokenRenewer renewer;

    @Test
    void scheduledTargetRenewalCommitsToPostgresIncrementsVersionPreservesRevisionAndPassesReadinessCheck() throws Exception {
        Fixture active = ensureFixture();
        Instant now = Instant.now().truncatedTo(ChronoUnit.SECONDS);
        Instant dueExpiry = now.plusSeconds(1200);
        Instant renewedExpiry = now.plusSeconds(3600);
        Instant manualRenewedExpiry = now.plusSeconds(4200);

        String dueToken = jwt(dueExpiry, "target-due-" + UUID.randomUUID());
        String autoRenewedToken = jwt(renewedExpiry, "target-auto-" + UUID.randomUUID());
        String manualRenewedToken = jwt(manualRenewedExpiry, "target-manual-" + UUID.randomUUID());
        active.register(dueToken, autoRenewedToken, renewedExpiry);
        active.register(autoRenewedToken, manualRenewedToken, manualRenewedExpiry);

        String targetNamespace = "pg-renew-" + TARGET_ID.toString().substring(0, 8);
        try {
            db.update("""
                    INSERT INTO registered_target(id, name, base_url, environment, namespace, deployment, container)
                    VALUES (?, ?, 'https://fixture.example.invalid', 'STAGING', ?, 'catalog-api', 'api')
                    """, TARGET_ID, "PG renewal fixture " + TARGET_ID, targetNamespace);

            var savePayload = JSON.createObjectNode()
                    .put("version", 0)
                    .put("targetRevision", 1)
                    .put("url", active.origin)
                    .put("ca", active.ca)
                    .put("namespace", RUNNER_NAMESPACE)
                    .put("token", dueToken)
                    .put("scopeAcknowledged", true);

            mvc.perform(put("/api/integrations/targets/" + TARGET_ID + "/execution-credential")
                            .with(csrf())
                            .contentType("application/json")
                            .content(savePayload.toString()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.worker.revision").value(1))
                    .andExpect(jsonPath("$.worker.version").value(1));

            // Execute scheduled renewal against real PostgreSQL (including V41 widened access_audit.action).
            var summary = renewer.renewDueTokens();
            assertThat(summary.renewed()).isGreaterThanOrEqualTo(1);
            assertThat(summary.failed()).isZero();
            assertThat(summary.expired()).isZero();

            // Verify real PostgreSQL commit: revision preserved at 1, version incremented to 2, new token stored.
            var row = db.queryForMap("SELECT revision, version FROM worker_connection WHERE target_id = ?", TARGET_ID);
            assertThat(((Number) row.get("revision")).longValue()).isEqualTo(1L);
            assertThat(((Number) row.get("version")).longValue()).isEqualTo(2L);
            assertThat(connections.kubernetesMaterial(TARGET_ID).token()).isEqualTo(autoRenewedToken);

            // Verify real access_audit row committed with the 33-character EXECUTION_CREDENTIAL_AUTO_RENEWED action.
            Integer autoAuditCount = db.queryForObject("""
                    SELECT count(*) FROM access_audit
                    WHERE actor = ? AND action = 'EXECUTION_CREDENTIAL_AUTO_RENEWED'
                      AND object_type = 'TARGET' AND object_id = ? AND outcome = 'SUCCESS'
                    """, Integer.class, WorkerTokenRenewer.SYSTEM_ACTOR, TARGET_ID);
            assertThat(autoAuditCount).isEqualTo(1);

            // Verify real worker readiness check passes against the renewed token & unchanged revision 1 grant.
            var check = workers.check(TARGET_ID);
            assertThat(check.state()).isEqualTo(WorkerCredentialVerifier.State.READY);
            assertThat(check.expiringSoon()).isFalse();
            assertThat(check.tokenExpiresAt()).isEqualTo(renewedExpiry);

            // Verify on-demand API renewal also commits cleanly (version 3, revision 1).
            mvc.perform(post("/api/integrations/targets/" + TARGET_ID + "/execution-credential/renew")
                            .with(csrf())
                            .contentType("application/json")
                            .content("{}"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.renewed").value(true))
                    .andExpect(jsonPath("$.state").value("READY"))
                    .andExpect(jsonPath("$.revision").value(1))
                    .andExpect(jsonPath("$.version").value(3));

            assertThat(connections.kubernetesMaterial(TARGET_ID).token()).isEqualTo(manualRenewedToken);
            Integer manualAuditCount = db.queryForObject("""
                    SELECT count(*) FROM access_audit
                    WHERE actor = 'admin' AND action = 'EXECUTION_CREDENTIAL_RENEWED'
                      AND object_type = 'TARGET' AND object_id = ? AND outcome = 'SUCCESS'
                    """, Integer.class, TARGET_ID);
            assertThat(manualAuditCount).isEqualTo(1);
        } finally {
            db.update("DELETE FROM access_audit WHERE object_id = ?", TARGET_ID);
            db.update("DELETE FROM worker_connection WHERE target_id = ?", TARGET_ID);
            db.update("DELETE FROM registered_target WHERE id = ?", TARGET_ID);
        }
    }

    @Test
    void scheduledAndOnDemandProjectWorkerRenewalCommitToPostgresWithAuditAndPreservedRevision() throws Exception {
        Fixture active = ensureFixture();
        Instant now = Instant.now().truncatedTo(ChronoUnit.SECONDS);
        Instant dueExpiry = now.plusSeconds(900);
        Instant autoExpiry = now.plusSeconds(3600);
        Instant manualExpiry = now.plusSeconds(4200);

        String dueToken = jwt(dueExpiry, "proj-due-" + UUID.randomUUID());
        String autoToken = jwt(autoExpiry, "proj-auto-" + UUID.randomUUID());
        String manualToken = jwt(manualExpiry, "proj-manual-" + UUID.randomUUID());
        active.register(dueToken, autoToken, autoExpiry);
        active.register(autoToken, manualToken, manualExpiry);

        String projectNs = "pg-proj-" + UUID.randomUUID().toString().substring(0, 8);
        try {
            var payload = JSON.createObjectNode()
                    .put("version", 0)
                    .put("url", active.origin)
                    .put("ca", active.ca)
                    .put("namespace", RUNNER_NAMESPACE)
                    .put("token", dueToken)
                    .put("scopeAcknowledged", true);

            mvc.perform(put("/api/projects/" + projectNs + "/worker")
                            .with(csrf())
                            .contentType("application/json")
                            .content(payload.toString()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.worker.revision").value(1))
                    .andExpect(jsonPath("$.worker.version").value(1));

            Integer autoAuditBefore = db.queryForObject("""
                    SELECT count(*) FROM access_audit
                    WHERE actor = ? AND action = 'PROJECT_WORKER_AUTO_RENEWED'
                      AND object_type = 'PROJECT' AND outcome = 'SUCCESS'
                    """, Integer.class, WorkerTokenRenewer.SYSTEM_ACTOR);

            var summary = renewer.renewDueTokens();
            assertThat(summary.renewed()).isGreaterThanOrEqualTo(1);
            assertThat(summary.failed()).isZero();

            var row = db.queryForMap(
                    "SELECT revision, version FROM project_worker_connection WHERE namespace = ?", projectNs);
            assertThat(((Number) row.get("revision")).longValue()).isEqualTo(1L);
            assertThat(((Number) row.get("version")).longValue()).isEqualTo(2L);

            Integer autoAuditAfter = db.queryForObject("""
                    SELECT count(*) FROM access_audit
                    WHERE actor = ? AND action = 'PROJECT_WORKER_AUTO_RENEWED'
                      AND object_type = 'PROJECT' AND outcome = 'SUCCESS'
                    """, Integer.class, WorkerTokenRenewer.SYSTEM_ACTOR);
            assertThat(autoAuditAfter).isEqualTo((autoAuditBefore == null ? 0 : autoAuditBefore) + 1);

            mvc.perform(post("/api/projects/" + projectNs + "/worker/renew")
                            .with(csrf())
                            .contentType("application/json")
                            .content("{}"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.renewed").value(true))
                    .andExpect(jsonPath("$.state").value("READY"))
                    .andExpect(jsonPath("$.revision").value(1))
                    .andExpect(jsonPath("$.version").value(3));

            var updated = db.queryForMap(
                    "SELECT revision, version FROM project_worker_connection WHERE namespace = ?", projectNs);
            assertThat(((Number) updated.get("revision")).longValue()).isEqualTo(1L);
            assertThat(((Number) updated.get("version")).longValue()).isEqualTo(3L);
            assertThat(projects.get(projectNs).worker().version()).isEqualTo(3L);
        } finally {
            db.update("DELETE FROM project_worker_connection WHERE namespace = ?", projectNs);
            db.update("DELETE FROM project WHERE namespace = ?", projectNs);
        }
    }

    private static String jwt(Instant exp, String jti) {
        String header = Base64.getUrlEncoder().withoutPadding()
                .encodeToString("{\"alg\":\"RS256\",\"typ\":\"JWT\"}".getBytes(StandardCharsets.UTF_8));
        String payload = Base64.getUrlEncoder().withoutPadding()
                .encodeToString(("{\"exp\":" + exp.getEpochSecond() + ",\"jti\":\"" + jti + "\"}").getBytes(StandardCharsets.UTF_8));
        return header + "." + payload + ".signature";
    }

    private static final class Fixture implements AutoCloseable {
        private record Minted(String token, Instant expiresAt) {}

        private final HttpsServer server;
        private final String ca;
        private final String origin;
        private final Map<String, Minted> transitions = new ConcurrentHashMap<>();
        private final Map<String, Boolean> validTokens = new ConcurrentHashMap<>();

        Fixture() throws Exception {
            var cert = new HeldCertificate.Builder()
                    .commonName("pg worker renewal fixture")
                    .addSubjectAlternativeName("127.0.0.1")
                    .certificateAuthority(0)
                    .build();
            ca = cert.certificatePem();
            server = HttpsServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.setHttpsConfigurator(new HttpsConfigurator(
                    new HandshakeCertificates.Builder().heldCertificate(cert).build().sslContext()));
            server.createContext("/", exchange -> {
                try (exchange) {
                    var body = JSON.readTree(exchange.getRequestBody());
                    String auth = exchange.getRequestHeaders().getFirst("Authorization");
                    String bearer = auth != null && auth.startsWith("Bearer ") ? auth.substring(7) : "";
                    String path = exchange.getRequestURI().getPath();
                    var reply = JSON.createObjectNode();
                    int status = 400;

                    if ("POST".equals(exchange.getRequestMethod())
                            && path.equals("/api/v1/namespaces/" + RUNNER_NAMESPACE + "/serviceaccounts/" + CONTROLLER_SA + "/token")
                            && "TokenRequest".equals(body.path("kind").asText())) {
                        Minted next = transitions.get(bearer);
                        if (next != null) {
                            reply.put("apiVersion", "authentication.k8s.io/v1")
                                    .put("kind", "TokenRequest");
                            reply.putObject("status")
                                    .put("token", next.token())
                                    .put("expirationTimestamp", next.expiresAt().toString());
                            status = 201;
                        } else {
                            status = 401;
                        }
                    } else if ("POST".equals(exchange.getRequestMethod())
                            && path.equals("/apis/authentication.k8s.io/v1/selfsubjectreviews")) {
                        if (validTokens.containsKey(bearer)) {
                            reply.putObject("status").putObject("userInfo")
                                    .put("username", CONTROLLER_USER)
                                    .put("uid", CONTROLLER_UID);
                            status = 201;
                        } else {
                            status = 401;
                        }
                    } else if ("POST".equals(exchange.getRequestMethod())
                            && path.equals("/apis/authorization.k8s.io/v1/selfsubjectaccessreviews")) {
                        if (validTokens.containsKey(bearer)
                                && RUNNER_NAMESPACE.equals(body.at("/spec/resourceAttributes/namespace").asText())) {
                            reply.putObject("status").put("allowed", true);
                            status = 201;
                        } else {
                            status = 401;
                        }
                    }
                    byte[] bytes = reply.toString().getBytes(StandardCharsets.UTF_8);
                    exchange.sendResponseHeaders(status, bytes.length);
                    exchange.getResponseBody().write(bytes);
                }
            });
            server.start();
            origin = "https://127.0.0.1:" + server.getAddress().getPort();
        }

        void register(String currentToken, String nextToken, Instant nextExpiry) {
            validTokens.put(currentToken, Boolean.TRUE);
            validTokens.put(nextToken, Boolean.TRUE);
            transitions.put(currentToken, new Minted(nextToken, nextExpiry));
        }

        @Override
        public void close() {
            server.stop(0);
        }
    }
}
