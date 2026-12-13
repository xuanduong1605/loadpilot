package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.ai.AssistantProvider;
import dev.loadpilot.experiments.*;
import dev.loadpilot.integrations.WorkerConnections;
import dev.loadpilot.integrations.WorkerCredentialVerifier;
import dev.loadpilot.integrations.k6.ExecutionClusterClients;
import dev.loadpilot.integrations.k6.ExecutionDestinationPolicy;
import dev.loadpilot.integrations.k6.K6MeasurementWindow;
import dev.loadpilot.integrations.k6.RuntimeAdmission;
import dev.loadpilot.measurements.MeasurementService;
import java.time.Duration;
import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Primary;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.when;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

/**
 * Integration regression suite covering post-warm-up SLO verdict persistence, terminal
 * telemetry state, immutable server-side display names, explicit repeat runs, readiness
 * receipt preflight, JWT expiry surfacing, transient recovery status, and AI disclosure
 * plus comparison mismatch contracts.
 */
@SpringBootTest(properties = {
        "platform.username=admin",
        "platform.password=integration-test-password-123",
        "platform.execution.monitor-enabled=true",
        "platform.execution.runtime-policy-json={\"namespace\":\"loadpilot-runners\",\"imageDigest\":\"example.invalid/k6@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"serviceAccount\":\"loadpilot-runner\",\"runtimeClass\":\"sandboxed\",\"temporaryStorageMiB\":32}",
        "GEMINI_API_KEY=fixture-gemini-credential",
        "spring.datasource.url=${TEST_DATABASE_URL:jdbc:postgresql://127.0.0.1:5432/loadpilot_test}",
        "spring.datasource.username=${TEST_DATABASE_USER:loadpilot_test}",
        "spring.datasource.password=${TEST_DATABASE_PASSWORD}"
})
@AutoConfigureMockMvc
@WithMockUser(username = "admin", roles = "OPERATOR")
class E2eFixesIntegrationTest {
    @TestConfiguration(proxyBeanMethods = false)
    static class Destinations {
        @Bean
        @Primary
        ExecutionDestinationPolicy fixtureDestinations() {
            return new ExecutionDestinationPolicy(
                    Map.of("https://catalog.example.test", List.of("192.0.2.10")),
                    host -> List.of(java.net.InetAddress.getByName("192.0.2.10")),
                    Duration.ofSeconds(2));
        }
    }
    @Autowired MockMvc mvc;
    @Autowired JdbcTemplate db;
    @Autowired ObjectMapper json;
    @Autowired ExperimentSnapshots.Store snapshots;
    @Autowired RunIntents runs;
    @Autowired RunMonitorStore monitorStore;
    @Autowired MeasurementService measurements;

    @MockitoBean RuntimeAdmission admission;
    @MockitoBean ExecutionClusterClients clients;
    @MockitoBean WorkerConnections workers;
    @MockitoBean AssistantProvider provider;
    @MockitoBean RunStartSchedule startSchedule;
    @MockitoBean RunMonitorSchedule monitorSchedule;
    @MockitoBean RunPartialResultSchedule partialSchedule;

    private UUID targetId;
    private UUID scenarioId;
    private int scenarioVersion;

    @BeforeEach
    void setupFixtures() throws Exception {
        when(admission.available()).thenReturn(true);
        when(admission.checksProfileOnReadiness()).thenReturn(false);
        when(workers.check(any())).thenReturn(new WorkerCredentialVerifier.Check(WorkerCredentialVerifier.State.READY));
        when(clients.binding(any(), any())).thenAnswer(inv -> new ExecutionClusterClients.Binding(
                (UUID) inv.getArgument(0), 1L, "https://worker-cluster.example.test:6443", List.of("127.0.0.1"),
                (String) inv.getArgument(1), List.of("READ", "STOP", "PREPARE", "ACTIVATE", "METRICS", "RECOVER", "RUNTIME", "PROBE_READ"),
                "a".repeat(64)));

        String targetBody = mvc.perform(post("/api/targets").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(Map.of(
                                "name", "Catalog E2E " + UUID.randomUUID().toString().substring(0, 6),
                                "baseUrl", "https://catalog.example.test",
                                "environment", "STAGING",
                                "namespace", "shop",
                                "deployment", "catalog-api",
                                "container", "catalog"))))
                .andExpect(status().isCreated())
                .andReturn().getResponse().getContentAsString();
        targetId = UUID.fromString(json.readTree(targetBody).path("id").asText());

        String source = "import http from 'k6/http';\nexport default function() { http.get('https://catalog.example.test/items', { timeout: '2s', redirects: 0 }); }\n";
        String scriptBody = mvc.perform(post("/api/scenarios").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(Map.of(
                                "name", "Catalog browse " + UUID.randomUUID().toString().substring(0, 6),
                                "source", source))))
                .andExpect(status().isCreated())
                .andReturn().getResponse().getContentAsString();
        var scriptNode = json.readTree(scriptBody);
        scenarioId = UUID.fromString(scriptNode.path("scenarioId").asText());
        scenarioVersion = scriptNode.path("version").asInt();
        String scriptSha = scriptNode.path("sha256").asText();

        String valBody = mvc.perform(post("/api/scenarios/" + scenarioId + "/versions/" + scenarioVersion + "/validation").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(Map.of("sha256", scriptSha))))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        UUID validationId = UUID.fromString(json.readTree(valBody).path("id").asText());

        mvc.perform(post("/api/scenarios/" + scenarioId + "/versions/" + scenarioVersion + "/approval").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(Map.of(
                                "sha256", scriptSha,
                                "validationId", validationId.toString(),
                                "acknowledged", true))))
                .andExpect(status().isOk());
    }

    private ExperimentDrafts.Input draftInput(String displayName, Long revision, int steadyRate, SloPolicy.Percentile percentile, int latencyMs) {
        var settings = new ExperimentSettingsApi.Settings(1, 200, 30, 5, latencyMs, 0.01, 1, 3, 300);
        var bounds = new ExecutionBounds(null, 20, 50, 1, 250, 256, 2000, 45, 10, 1);
        var profile = new LoadProfile(LoadProfile.Mode.SINGLE_RUN, LoadProfile.Shape.STEADY, steadyRate,
                List.of(new LoadProfile.Stage(30, steadyRate)), 25);
        var slo = new SloPolicy(percentile, latencyMs, 0.01, SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR,
                null, null, null, List.of());
        return new ExperimentDrafts.Input(targetId, settings, revision, scenarioId, scenarioVersion, bounds, profile, slo, displayName);
    }

    private UUID createFinalizedSnapshot(String displayName, int steadyRate, SloPolicy.Percentile percentile, int latencyMs) throws Exception {
        String draftBody = mvc.perform(post("/api/experiments/drafts").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(draftInput(displayName, null, steadyRate, percentile, latencyMs))))
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.displayName").value(displayName))
                .andReturn().getResponse().getContentAsString();
        UUID draftId = UUID.fromString(json.readTree(draftBody).path("id").asText());

        String reviewBody = mvc.perform(get("/api/experiments/drafts/" + draftId + "/review"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        String sha256 = json.readTree(reviewBody).path("sha256").asText();

        String snapBody = mvc.perform(post("/api/experiments/drafts/" + draftId + "/finalize").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(Map.of("revision", 1, "reviewHash", sha256, "acknowledged", true))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.displayName").value(displayName))
                .andReturn().getResponse().getContentAsString();
        return UUID.fromString(json.readTree(snapBody).path("id").asText());
    }

    private static RunIntents.Start startReq(UUID snapshotId, String sha256, UUID requestKey, boolean repeat) {
        return new RunIntents.Start(snapshotId, requestKey, sha256, true, repeat, null, null);
    }

    @Test
    void displayNamePersistsImmutablyAcrossSnapshotsAndRunsWhenDraftRenamed() throws Exception {
        // Control characters in displayName must be rejected.
        mvc.perform(post("/api/experiments/drafts").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(draftInput("Invalid\nname", null, 50, SloPolicy.Percentile.P99, 5))))
                .andExpect(status().isBadRequest());

        String originalName = "Catalog p99 steady baseline";
        String draftBody = mvc.perform(post("/api/experiments/drafts").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(draftInput(originalName, null, 50, SloPolicy.Percentile.P99, 5))))
                .andExpect(status().isCreated())
                .andReturn().getResponse().getContentAsString();
        UUID draftId = UUID.fromString(json.readTree(draftBody).path("id").asText());

        String reviewBody = mvc.perform(get("/api/experiments/drafts/" + draftId + "/review"))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString();
        String sha256 = json.readTree(reviewBody).path("sha256").asText();
        String snapBody = mvc.perform(post("/api/experiments/drafts/" + draftId + "/finalize").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(Map.of("revision", 1, "reviewHash", sha256, "acknowledged", true))))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        UUID snapshotId = UUID.fromString(json.readTree(snapBody).path("id").asText());

        String runBody = mvc.perform(post("/api/experiments/runs").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(startReq(snapshotId, sha256, UUID.randomUUID(), false))))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.displayName").value(originalName))
                .andReturn().getResponse().getContentAsString();
        UUID runId = UUID.fromString(json.readTree(runBody).path("id").asText());

        // Rename the mutable draft — historical snapshot and run must keep originalName.
        String renamed = "Catalog draft v2 renamed";
        mvc.perform(put("/api/experiments/drafts/" + draftId).with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(draftInput(renamed, 1L, 50, SloPolicy.Percentile.P99, 5))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.displayName").value(renamed));

        mvc.perform(get("/api/experiments/snapshots/" + snapshotId))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.displayName").value(originalName));
        mvc.perform(get("/api/experiments/runs/" + runId))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.displayName").value(originalName));
    }

    @Test
    void explicitRepeatRunCreatesDistinctRunWhileNonRepeatStillRejectsDuplicateSnapshotStart() throws Exception {
        UUID snapshotId = createFinalizedSnapshot("Catalog repeat test", 40, SloPolicy.Percentile.P95, 200);
        String sha256 = snapshots.get(snapshotId).sha256();
        UUID key1 = UUID.randomUUID();
        String run1Body = mvc.perform(post("/api/experiments/runs").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(startReq(snapshotId, sha256, key1, false))))
                .andExpect(status().isAccepted())
                .andReturn().getResponse().getContentAsString();
        UUID run1Id = UUID.fromString(json.readTree(run1Body).path("id").asText());

        // Without repeat=true, a different requestKey on the same snapshot is still rejected (409).
        mvc.perform(post("/api/experiments/runs").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(startReq(snapshotId, sha256, UUID.randomUUID(), false))))
                .andExpect(status().isConflict());

        // Transition run1 to terminal so the target has no active run blocking repeat.
        db.update("UPDATE experiment_run SET status='COMPLETED' WHERE id=?", run1Id);

        // Start readiness with repeat=true should allow starting again.
        mvc.perform(get("/api/experiments/runs/start-readiness?snapshotId=" + snapshotId + "&repeat=true"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.gate").value("READY"));

        UUID repeatKey = UUID.randomUUID();
        String run2Body = mvc.perform(post("/api/experiments/runs").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(startReq(snapshotId, sha256, repeatKey, true))))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.repeatOfRunId").value(run1Id.toString()))
                .andReturn().getResponse().getContentAsString();
        UUID run2Id = UUID.fromString(json.readTree(run2Body).path("id").asText());
        assertThat(run2Id).isNotEqualTo(run1Id);

        // Idempotent replay with same repeatKey returns the exact same run2.
        mvc.perform(post("/api/experiments/runs").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(startReq(snapshotId, sha256, repeatKey, true))))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.id").value(run2Id.toString()));
    }

    @Test
    void readinessPreflightDetectsMissingSignedReceiptAndSurfacesExpiringToken() throws Exception {
        UUID snapshotId = createFinalizedSnapshot("Catalog readiness preflight", 30, SloPolicy.Percentile.P95, 200);
        Instant soonExpiry = Instant.now().plusSeconds(300);
        when(workers.check(any())).thenReturn(new WorkerCredentialVerifier.Check(
                WorkerCredentialVerifier.State.READY, "Token expires soon", soonExpiry, true));
        when(admission.checksProfileOnReadiness()).thenReturn(true);
        when(admission.preflight(any())).thenReturn(new RuntimeAdmission.Preflight(
                false, "No valid signed runtime receipt found for this profile.", "deadbeef".repeat(8), null, 0));

        mvc.perform(get("/api/experiments/runs/start-readiness?snapshotId=" + snapshotId))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.gate").value("RUNTIME_EVIDENCE_MISSING"))
                .andExpect(jsonPath("$.workerTokenExpiringSoon").value(true))
                .andExpect(jsonPath("$.runtimeProfileSha256").value("deadbeef".repeat(8)));

        // Once receipt is valid, readiness flips to READY while still warning about expiringSoon token.
        Instant validUntil = Instant.now().plusSeconds(3600);
        when(admission.preflight(any())).thenReturn(new RuntimeAdmission.Preflight(
                true, "Signed runtime evidence verified.", "deadbeef".repeat(8), validUntil, 1));
        mvc.perform(get("/api/experiments/runs/start-readiness?snapshotId=" + snapshotId))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.gate").value("READY"))
                .andExpect(jsonPath("$.workerTokenExpiringSoon").value(true))
                .andExpect(jsonPath("$.runtimeEvidenceValidUntil").isNotEmpty());
    }

    @Test
    void terminalRunMetricsReturnRunEndedWithPersistedSloVerdictAndRecoveryStatus() throws Exception {
        UUID snapshotId = createFinalizedSnapshot("Catalog p99 verdict run", 2, SloPolicy.Percentile.P99, 5);
        String sha256 = snapshots.get(snapshotId).sha256();
        String runBody = mvc.perform(post("/api/experiments/runs").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(startReq(snapshotId, sha256, UUID.randomUUID(), false))))
                .andExpect(status().isAccepted())
                .andReturn().getResponse().getContentAsString();
        UUID runId = UUID.fromString(json.readTree(runBody).path("id").asText());
        var savedRun = runs.get(runId);

        // Simulate transient RECOVERY_REQUIRED with observation reason.
        db.update("UPDATE experiment_run SET status='RECOVERY_REQUIRED' WHERE id=?", runId);
        monitorStore.recordObservationNote(runId, "Temporary API server timeout while reading k6 Job");
        mvc.perform(get("/api/experiments/runs/" + runId + "/monitor"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.reconcilingAutomatically").value(true))
                .andExpect(jsonPath("$.monitor.lastObservationReason").value("Temporary API server timeout while reading k6 Job"))
                .andExpect(jsonPath("$.monitor.lastObservedAt").isNotEmpty());

        // Transition to COMPLETED and persist post-warmup window evidence where warmup spiked (120ms) but measured p99 <= 5ms -> PASS.
        db.update("UPDATE experiment_run SET status='COMPLETED' WHERE id=?", runId);
        Instant start = Instant.parse("2026-12-13T10:00:00Z");
        StringBuilder ndjson = new StringBuilder();
        ndjson.append(point("http_reqs", start.plusSeconds(1), 1.0, "200", "0"));
        ndjson.append(point("http_req_duration", start.plusSeconds(1), 120.0, "200", "0"));
        for (int i = 0; i < 50; i++) {
            Instant t = start.plusMillis(5000 + i * 480L);
            ndjson.append(point("http_reqs", t, 1.0, "200", "0"));
            ndjson.append(point("http_req_duration", t, 2.5, "200", "0"));
            ndjson.append(point("iterations", t, 1.0, "200", "0"));
        }
        var parsed = new K6MeasurementWindow(json).parse(ndjson.toString(), start, start.plusSeconds(30), 5, 25);
        assertThat(parsed.complete()).isTrue();
        var evidence = parsed.toEvidence(runId, savedRun.attemptId(), savedRun.shardId(), snapshotId,
                25, 2.0, "iterations/s", start.plusSeconds(31));
        var verdict = measurements.evaluateAndPersist(runId, evidence, dev.loadpilot.measurements.ValidityPolicy.defaults(), "worker-results");
        assertThat(verdict.outcome().name()).isEqualTo("PASS");

        // Terminal run metrics must report RUN_ENDED and the persisted PASS verdict (never "Waiting for a running worker").
        mvc.perform(get("/api/experiments/runs/" + runId + "/metrics"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.verdict").value("PASS"))
                .andExpect(jsonPath("$.http.state").value("RUN_ENDED"))
                .andExpect(jsonPath("$.http.message").value(org.hamcrest.Matchers.containsString("Live polling has ended")));
    }

    @Test
    void assistantCapabilitiesAndComparisonMismatchesExposeDisclosureAndDifferences() throws Exception {
        mvc.perform(get("/api/assistant/capabilities"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.providerAvailable").value(true))
                .andExpect(jsonPath("$.providerName").value("Google Gemini"))
                .andExpect(jsonPath("$.storedInPlatform").value(true))
                .andExpect(jsonPath("$.analysisFields").isArray());

        // Create two runs with different steady rates so comparison-mismatches explains the exact difference.
        UUID snap1 = createFinalizedSnapshot("Catalog 20rps", 20, SloPolicy.Percentile.P99, 5);
        String run1Body = mvc.perform(post("/api/experiments/runs").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(startReq(snap1, snapshots.get(snap1).sha256(), UUID.randomUUID(), false))))
                .andExpect(status().isAccepted()).andReturn().getResponse().getContentAsString();
        UUID run1Id = UUID.fromString(json.readTree(run1Body).path("id").asText());
        db.update("UPDATE experiment_run SET status='COMPLETED' WHERE id=?", run1Id);

        UUID snap2 = createFinalizedSnapshot("Catalog 80rps", 80, SloPolicy.Percentile.P99, 5);
        String run2Body = mvc.perform(post("/api/experiments/runs").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(startReq(snap2, snapshots.get(snap2).sha256(), UUID.randomUUID(), false))))
                .andExpect(status().isAccepted()).andReturn().getResponse().getContentAsString();
        UUID run2Id = UUID.fromString(json.readTree(run2Body).path("id").asText());
        db.update("UPDATE experiment_run SET status='COMPLETED' WHERE id=?", run2Id);

        mvc.perform(get("/api/assistant/runs/" + run2Id + "/comparison-mismatches"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$[0].id").value(run1Id.toString()))
                .andExpect(jsonPath("$[0].reasons").isNotEmpty());
    }

    private static String point(String metric, Instant time, double value, String status, String errorCode) {
        return "{\"type\":\"Point\",\"metric\":\"" + metric + "\",\"data\":{\"time\":\"" + time
                + "\",\"value\":" + value + ",\"tags\":{\"scenario\":\"trial\",\"status\":\"" + status
                + "\",\"error_code\":\"" + errorCode + "\"}}}\n";
    }
}
