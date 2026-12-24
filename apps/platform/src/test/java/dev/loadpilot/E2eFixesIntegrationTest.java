package dev.loadpilot;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.ai.AssistantApi;
import dev.loadpilot.ai.AssistantProvider;
import dev.loadpilot.experiments.*;
import dev.loadpilot.integrations.ConnectionStore;
import dev.loadpilot.integrations.WorkerConnections;
import dev.loadpilot.integrations.WorkerCredentialVerifier;
import dev.loadpilot.integrations.k6.ExecutionClusterClients;
import dev.loadpilot.integrations.k6.ExecutionDestinationPolicy;
import dev.loadpilot.integrations.k6.K6MeasurementWindow;
import dev.loadpilot.integrations.k6.K6TerminalSummary;
import dev.loadpilot.integrations.k6.KubernetesWorkerCollector;
import dev.loadpilot.integrations.k6.KubernetesWorkerLogs;
import dev.loadpilot.integrations.k6.RuntimeAdmission;
import dev.loadpilot.measurements.GeneratorHealth;
import dev.loadpilot.measurements.MeasurementService;
import dev.loadpilot.measurements.ValidityPolicy;
import dev.loadpilot.scenarios.ScenarioApi;
import dev.loadpilot.scenarios.ScenarioStore;
import dev.loadpilot.targets.TargetInput;
import dev.loadpilot.targets.TargetStore;
import io.kubernetes.client.openapi.apis.CoreV1Api;
import io.kubernetes.client.openapi.models.V1ContainerState;
import io.kubernetes.client.openapi.models.V1ContainerStateTerminated;
import io.kubernetes.client.openapi.models.V1ContainerStatus;
import io.kubernetes.client.openapi.models.V1JobCondition;
import io.kubernetes.client.openapi.models.V1JobStatus;
import io.kubernetes.client.openapi.models.V1Pod;
import io.kubernetes.client.openapi.models.V1PodStatus;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.temporal.ChronoUnit;
import java.util.*;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.mockito.ArgumentCaptor;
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
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.hamcrest.Matchers.allOf;
import static org.hamcrest.Matchers.containsString;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;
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
                    host -> List.of(InetAddress.getByName("192.0.2.10")),
                    Duration.ofSeconds(2));
        }
    }
    @Autowired MockMvc mvc;
    @Autowired JdbcTemplate db;
    @Autowired ObjectMapper json;
    @Autowired ExperimentSnapshots.Store snapshots;
    @Autowired ExperimentDrafts.Store drafts;
    @Autowired TargetStore targets;
    @Autowired ScenarioStore scenarios;
    @Autowired RunIntents runs;
    @Autowired RunObservations observations;
    @Autowired RunResults runResults;
    @Autowired RunMonitorStore monitorStore;
    @Autowired MeasurementService measurements;
    @Autowired ExecutionPlans executionPlans;
    @Autowired ExecutionPreflight executionPreflight;
    @Autowired WorkerResultService workerResultService;
    @Autowired GeneratorHealthCollector generatorHealth;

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

        // Once receipt is valid, readiness flips to READY while still warning about expiringSoon token and surfacing verified node count.
        Instant validUntil = Instant.now().plusSeconds(3600);
        when(admission.preflight(any())).thenReturn(new RuntimeAdmission.Preflight(
                true, "Signed runtime evidence verified.", "deadbeef".repeat(8), validUntil, 2, null));
        mvc.perform(get("/api/experiments/runs/start-readiness?snapshotId=" + snapshotId))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.gate").value("READY"))
                .andExpect(jsonPath("$.workerTokenExpiringSoon").value(true))
                .andExpect(jsonPath("$.runtimeEvidenceValidUntil").isNotEmpty())
                .andExpect(jsonPath("$.runtimeEvidenceVerifiedNodes").value(2));

        // Signature failure surfaces SIGNATURE_INVALID failure kind distinctly from missing/expired receipts.
        when(admission.preflight(any())).thenReturn(new RuntimeAdmission.Preflight(
                false, "Signed runtime probe receipt failed Ed25519 signature verification.", "deadbeef".repeat(8), null, null, "SIGNATURE_INVALID"));
        mvc.perform(get("/api/experiments/runs/start-readiness?snapshotId=" + snapshotId))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.gate").value("RUNTIME_EVIDENCE_MISSING"))
                .andExpect(jsonPath("$.runtimeEvidenceFailureKind").value("SIGNATURE_INVALID"));
    }

    @ParameterizedTest
    @EnumSource(value = RunLifecycle.WorkerState.class, names = {"UNREACHABLE", "PENDING"})
    void transientObservationFailurePreservesLastVerifiedWorkerStateAndRecoversWithSingleSubmission(RunLifecycle.WorkerState gap) throws Exception {
        UUID snapshotId = createFinalizedSnapshot("Catalog transient observation", 2, SloPolicy.Percentile.P99, 5);
        String sha256 = snapshots.get(snapshotId).sha256();
        String runBody = mvc.perform(post("/api/experiments/runs").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(startReq(snapshotId, sha256, UUID.randomUUID(), false))))
                .andExpect(status().isAccepted())
                .andReturn().getResponse().getContentAsString();
        UUID runId = UUID.fromString(json.readTree(runBody).path("id").asText());
        var reserved = runs.claimSubmission(runId);
        var submitOp = reserved.operations().stream().filter(op -> op.kind().equals("SUBMIT")).findFirst().orElseThrow();

        // 1. Worker verified RUNNING on job-uid-recovery.
        var running = observations.record(runId, new RunObservations.Observation(
                UUID.randomUUID(), reserved.attemptId(), submitOp.id(), reserved.revision(),
                reserved.workerName(), "job-uid-recovery", RunLifecycle.WorkerState.RUNNING, false));
        assertThat(running.status()).isEqualTo(RunLifecycle.Status.RUNNING);

        // 2. Transient Kubernetes API observation gap records UNREACHABLE -> RECOVERY_REQUIRED.
        var unreachable = observations.record(runId, new RunObservations.Observation(
                UUID.randomUUID(), running.attemptId(), submitOp.id(), running.revision(),
                running.workerName(), running.workerUid(), gap, false));
        assertThat(unreachable.status()).isEqualTo(RunLifecycle.Status.RECOVERY_REQUIRED);
        monitorStore.recordObservationNote(runId, "Transient worker observation gap; retrying automatically.");

        // Monitor API must preserve lastVerifiedWorkerState=RUNNING (never UNREACHABLE) and report auto-reconciliation without operator action.
        mvc.perform(get("/api/experiments/runs/" + runId + "/monitor"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.reconcilingAutomatically").value(true))
                .andExpect(jsonPath("$.operatorActionRequired").value(false))
                .andExpect(jsonPath("$.monitor.lastVerifiedWorkerState").value("RUNNING"))
                .andExpect(jsonPath("$.monitor.lastVerifiedWorkerAt").isNotEmpty())
                .andExpect(jsonPath("$.monitor.latestObservationState").value(gap.name()))
                .andExpect(jsonPath("$.monitor.observationUnavailable").value(gap == RunLifecycle.WorkerState.UNREACHABLE));

        if (gap == RunLifecycle.WorkerState.PENDING) {
            assertThat(unreachable.workerState()).isEqualTo("RUNNING");
            var retry = observations.record(runId, new RunObservations.Observation(
                    UUID.randomUUID(), running.attemptId(), submitOp.id(), unreachable.revision(),
                    running.workerName(), running.workerUid(), gap, false));
            assertThat(retry.status()).isEqualTo(RunLifecycle.Status.RECOVERY_REQUIRED);
            var done = observations.record(runId, new RunObservations.Observation(
                    UUID.randomUUID(), running.attemptId(), submitOp.id(), retry.revision(),
                    running.workerName(), running.workerUid(), RunLifecycle.WorkerState.SUCCEEDED, true));
            assertThat(done.status()).isEqualTo(RunLifecycle.Status.COMPLETED);
            assertThat(done.operations().stream().filter(op -> op.kind().equals("SUBMIT")).count()).isOne();
            return;
        }

        // 3. Subsequent observation recovers to RUNNING and then COMPLETED with only one SUBMIT operation.
        var recovered = observations.record(runId, new RunObservations.Observation(
                UUID.randomUUID(), unreachable.attemptId(), submitOp.id(), unreachable.revision(),
                unreachable.workerName(), unreachable.workerUid(), RunLifecycle.WorkerState.RUNNING, false));
        assertThat(recovered.status()).isEqualTo(RunLifecycle.Status.RUNNING);
        var completed = observations.record(runId, new RunObservations.Observation(
                UUID.randomUUID(), recovered.attemptId(), submitOp.id(), recovered.revision(),
                recovered.workerName(), recovered.workerUid(), RunLifecycle.WorkerState.SUCCEEDED, true));
        assertThat(completed.status()).isEqualTo(RunLifecycle.Status.COMPLETED);
        assertThat(completed.operations().stream().filter(op -> op.kind().equals("SUBMIT")).count()).isOne();
    }

    @Test
    void slowCollectionKeepsReportsInterimUntilCollectionEnds() throws Exception {
        var snapshot = createFinalizedSnapshot("Slow collection", 2, SloPolicy.Percentile.P99, 5);
        var run = runs.reserve(startReq(snapshot, snapshots.get(snapshot).sha256(), UUID.randomUUID(), false), "admin");
        var id = run.id();
        var claim = monitorStore.claim(id);
        db.update("UPDATE experiment_attempt SET worker_uid='fixture-worker',worker_state='SUCCEEDED' WHERE run_id=?", id);
        db.update("UPDATE experiment_run SET status='COMPLETED' WHERE id=?", id);
        String url = "/api/experiments/runs/" + id;
        mvc.perform(get(url)).andExpect(jsonPath("$.verdict").value("EVALUATING"));
        mvc.perform(get(url + "/verdict")).andExpect(jsonPath("$.outcome").value("EVALUATING"));
        mvc.perform(get(url + "/result")).andExpect(jsonPath("$.verdict").value("EVALUATING"));
        mvc.perform(post("/api/assistant/conversations/" + UUID.randomUUID() + "/analysis").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(new AssistantApi.AnalysisRequest(UUID.randomUUID(), 0, id, null))))
                .andExpect(status().isConflict());
        mvc.perform(post(url + "/verdict/evaluate").with(csrf())).andExpect(status().isConflict());
        mvc.perform(post("/api/reports/runs/" + id).with(csrf())).andExpect(status().isCreated())
                .andExpect(jsonPath("$.document.sloVerdict").value("EVALUATING"));
        assertThat(monitorStore.finish(claim, RunMonitorStore.Outcome.CLEANED_NO_RESULT)).isTrue();
        mvc.perform(get(url + "/verdict")).andExpect(jsonPath("$.outcome").value("UNEVALUATED"));
        mvc.perform(post("/api/reports/runs/" + id).with(csrf())).andExpect(status().isCreated());
        mvc.perform(get("/api/reports?runId=" + id)).andExpect(status().isOk())
                .andExpect(jsonPath("$[0].captureState").value("FINAL"))
                .andExpect(jsonPath("$[1].captureState").value("INTERIM"))
                .andExpect(jsonPath("$[1].sloVerdict").value("EVALUATING"));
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
        var verdict = measurements.evaluateAndPersist(runId, evidence, ValidityPolicy.defaults(), "worker-results");
        assertThat(verdict.outcome().name()).isEqualTo("PASS");

        // Terminal run metrics must report RUN_ENDED and the persisted PASS verdict (never "Waiting for a running worker").
        mvc.perform(get("/api/experiments/runs/" + runId + "/metrics"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.verdict").value("PASS"))
                .andExpect(jsonPath("$.http.state").value("RUN_ENDED"))
                .andExpect(jsonPath("$.http.message").value(containsString("Live polling has ended")));

        // Healthy PASS run with captured measurement window and 0% errors must omit suggestedChange from schema (never empty enum: []).
        when(provider.analyzeRun(any(), any())).thenReturn("{\"findings\":[{\"hypothesis\":\"Post-warm-up window met p99 threshold.\",\"suggestedCheck\":\"Repeat at higher target rate if exploring headroom.\",\"evidenceIds\":[\"MEASUREMENT_WINDOW\"]}]}");
        mvc.perform(post("/api/assistant/conversations/" + UUID.randomUUID() + "/analysis").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(new AssistantApi.AnalysisRequest(UUID.randomUUID(), 0, runId, null))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.turn.reply.analysis.status").value("READY"));
        var schemaCaptor = ArgumentCaptor.forClass(JsonNode.class);
        verify(provider, atLeastOnce()).analyzeRun(any(), schemaCaptor.capture());
        var itemProps = schemaCaptor.getValue().path("properties").path("findings").path("items").path("properties");
        assertThat(itemProps.has("suggestedChange")).isFalse();
    }

    @Test
    void assistantCapabilitiesAndComparisonMismatchesExposeDisclosureAndDifferences() throws Exception {
        mvc.perform(get("/api/assistant/capabilities"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.providerAvailable").value(true))
                .andExpect(jsonPath("$.providerName").value("AI Assistant"))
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

    @Test
    void verdictEndpointReturns200InReadOnlyTransactionAcrossMissingValidAndInvalidGrafanaUrlsAndExportsMetrics() throws Exception {
        UUID snapshotId = createFinalizedSnapshot("Catalog verdict read-only check", 2, SloPolicy.Percentile.P99, 5);
        String sha256 = snapshots.get(snapshotId).sha256();
        String runBody = mvc.perform(post("/api/experiments/runs").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(startReq(snapshotId, sha256, UUID.randomUUID(), false))))
                .andExpect(status().isAccepted())
                .andReturn().getResponse().getContentAsString();
        UUID runId = UUID.fromString(json.readTree(runBody).path("id").asText());
        var savedRun = runs.get(runId);
        db.update("UPDATE experiment_run SET status='COMPLETED' WHERE id=?", runId);

        // 1. Legacy/unevaluated run with missing Grafana ref -> HTTP 200 (never 500 SQLSTATE 25006).
        mvc.perform(get("/api/experiments/runs/" + runId + "/verdict"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.outcome").value("UNEVALUATED"))
                .andExpect(jsonPath("$.grafanaUrl").doesNotExist());

        // 2. Valid Grafana URL -> HTTP 200 with contextual var-namespace/var-deployment/var-run parameters.
        db.update("UPDATE registered_target SET monitoring_ref=? WHERE id=?", "https://grafana.example.test/d/catalog", targetId);
        mvc.perform(get("/api/experiments/runs/" + runId + "/verdict"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.grafanaUrl").value(allOf(
                        containsString("https://grafana.example.test/d/catalog?"),
                        containsString("var-namespace=shop"),
                        containsString("var-deployment=catalog-api"),
                        containsString("var-run=" + runId))));

        // 3. Invalid/malformed Grafana URL -> HTTP 200 with null grafanaUrl (isolated from read-only transaction).
        db.update("UPDATE registered_target SET monitoring_ref=? WHERE id=?", "not a valid uri %%%", targetId);
        mvc.perform(get("/api/experiments/runs/" + runId + "/verdict"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.grafanaUrl").doesNotExist());

        // 4. Persist evaluated FAIL verdict (p99 breach + fixture checks + 0 dropped) and verify verdict + CSV/HTML export.
        Instant start = Instant.parse("2026-12-14T08:00:00Z");
        StringBuilder ndjson = new StringBuilder();
        for (int s = 0; s < 5; s++) {
            ndjson.append(point("http_reqs", start.plusSeconds(s), 1.0, "200", ""));
            ndjson.append(point("http_req_duration", start.plusSeconds(s), 2.0, "200", ""));
        }
        for (int i = 0; i < 50; i++) {
            Instant t = start.plusMillis(5000 + i * 480L);
            ndjson.append(point("http_reqs", t, 1.0, "200", ""));
            ndjson.append(point("http_req_duration", t, i == 49 ? 11.2 : 3.0, "200", ""));
            ndjson.append(point("iterations", t, 1.0, "200", ""));
            ndjson.append("{\"type\":\"Point\",\"metric\":\"checks\",\"data\":{\"time\":\"" + t + "\",\"value\":1,\"tags\":{\"scenario\":\"trial\"}}}\n");
        }
        var parsed = new K6MeasurementWindow(json).parse(ndjson.toString(), start, start.plusSeconds(30), 5, 25);
        assertThat(parsed.complete()).isTrue();
        var evidence = parsed.toEvidence(runId, savedRun.attemptId(), savedRun.shardId(), snapshotId,
                25, 2.0, "iterations/s", start.plusSeconds(35));
        measurements.evaluateAndPersist(runId, evidence, ValidityPolicy.defaults(), "worker-results");

        db.update("UPDATE registered_target SET monitoring_ref=? WHERE id=?", "https://grafana.example.test/d/catalog", targetId);
        mvc.perform(get("/api/experiments/runs/" + runId + "/verdict"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.outcome").value("FAIL"))
                .andExpect(jsonPath("$.evidence.checksPassed").value(50))
                .andExpect(jsonPath("$.evidence.checksFailed").value(0))
                .andExpect(jsonPath("$.evidence.droppedIterations").value(0))
                .andExpect(jsonPath("$.grafanaUrl").value(containsString("&from=")));

        // Immutable report creation + CSV export must include checks_passed, dropped_iterations, p99_latency_ms, and scope.
        String reportBody = mvc.perform(post("/api/reports/runs/" + runId).with(csrf())
                        .contentType("application/json").content("{}"))
                .andExpect(status().isCreated())
                .andReturn().getResponse().getContentAsString();
        String reportId = json.readTree(reportBody).path("id").asText();
        String csv = mvc.perform(get("/api/reports/" + reportId + "/export?format=csv"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        assertThat(csv)
                .contains("measurement_scope,MEASUREMENT_WINDOW_EXCLUDING_WARMUP")
                .contains("p99_latency_ms")
                .contains("generator,health,UNKNOWN")
                .contains("dropped_iterations,0")
                .contains("checks_passed,50")
                .contains("checks_failed,0");
    }

    @Test
    void realClusterInterceptorAllowsCompletedPodLogScopeAndRetryPersistsVerdictAfterWholeRunExists() throws Exception {
        try (var fixture = new KubernetesWorkerActivatorTest().new Fixture()) {
            var store = mock(ConnectionStore.class);
            when(store.view(targetId)).thenReturn(new ConnectionStore.View(1, fixture.origin(), fixture.ca, true, "", "", false, null));
            when(store.kubernetesMaterial(targetId)).thenReturn(new ConnectionStore.KubernetesMaterial(1, fixture.origin(), fixture.ca, "fixture-token"));
            String grantJson = json.writeValueAsString(List.of(Map.of(
                    "targetId", targetId.toString(),
                    "connectionRevision", 1,
                    "origin", fixture.origin(),
                    "addresses", List.of("127.0.0.1"),
                    "namespace", "loadpilot-runners",
                    "operations", List.of("READ", "STOP", "PREPARE", "ACTIVATE", "METRICS", "RECOVER", "RUNTIME", "PROBE_READ"))));
            var realClients = new ExecutionClusterClients(grantJson, json, store);
            var binding = realClients.binding(targetId, "loadpilot-runners");

            // Prepare a real snapshot, run, and persisted execution plan bound to the fixture's Job/Pod.
            UUID snapshotId = createFinalizedSnapshot("Catalog real-interceptor verdict", 2, SloPolicy.Percentile.P99, 5);
            String sha256 = snapshots.get(snapshotId).sha256();
            String runBody = mvc.perform(post("/api/experiments/runs").with(csrf())
                            .contentType("application/json")
                            .content(json.writeValueAsString(startReq(snapshotId, sha256, UUID.randomUUID(), false))))
                    .andExpect(status().isAccepted())
                    .andReturn().getResponse().getContentAsString();
            UUID runId = UUID.fromString(json.readTree(runBody).path("id").asText());
            var run = runs.get(runId);

            // Wire the mocked clients bean to delegate to the REAL ExecutionClusterClients (real OkHttp scope interceptor!).
            when(clients.binding(any(), any())).thenAnswer(c -> realClients.binding(c.getArgument(0), c.getArgument(1)));
            when(clients.openBound(any(), any())).thenAnswer(c -> realClients.openBound(c.getArgument(0), c.getArgument(1)));
            when(clients.openWorkerLogs(any(), any(), any())).thenAnswer(c -> realClients.openWorkerLogs(c.getArgument(0), c.getArgument(1), c.getArgument(2)));
            when(clients.openCompletedWorkerLogs(any(), any(), any())).thenAnswer(c -> realClients.openCompletedWorkerLogs(c.getArgument(0), c.getArgument(1), c.getArgument(2)));

            // Build & save execution plan + bind confirmed SUBMIT + terminal COMPLETED status on the fixture Job/Pod.
            runs.claimSubmission(runId);
            var candidate = executionPreflight.prepare(runId);
            var savedPlan = executionPreflight.persist(runId, candidate.plan().sha256(), candidate.destination(), "admin");
            fixture.configure(candidate.plan());
            fixture.job.getSpec().suspend(false);
            fixture.job.status(new V1JobStatus().succeeded(1).active(0).failed(0)
                    .conditions(List.of(new V1JobCondition().type("Complete").status("True"))));
            String jobUid = fixture.job.getMetadata().getUid();
            db.update("UPDATE experiment_attempt SET worker_uid=?, worker_state='SUCCEEDED' WHERE id=?", jobUid, run.attemptId());
            db.update("UPDATE experiment_operation SET status='CONFIRMED' WHERE id=?", savedPlan.submitOperationId());
            db.update("UPDATE experiment_run SET status='COMPLETED' WHERE id=?", runId);
            run = runs.get(runId);

            Instant started = Instant.now().minusSeconds(40).truncatedTo(ChronoUnit.SECONDS);
            Instant finished = started.plusSeconds(30);
            var summaryObj = new K6TerminalSummary.Summary(
                    K6TerminalSummary.FIRST_SCHEMA, runId, run.attemptId(), run.shardId(),
                    sha256, snapshots.get(snapshotId).inputs().scenario().script().sha256(),
                    30000.0, 60L, 0.0, 60L, 0L,
                    new K6TerminalSummary.DurationMs(2.0, 12.0, 3.5, 3.0, 4.0, 4.5, 11.5));
            String summaryJson = json.writeValueAsString(summaryObj);
            V1Pod terminatedPod = fixture.selectedPod();
            terminatedPod.spec(fixture.job.getSpec().getTemplate().getSpec());
            terminatedPod.setStatus(new V1PodStatus()
                    .phase("Succeeded")
                    .containerStatuses(List.of(new V1ContainerStatus()
                            .name("k6")
                            .image(fixture.job.getSpec().getTemplate().getSpec().getContainers().getFirst().getImage())
                            .imageID("sha256:" + "a".repeat(64))
                            .ready(false)
                            .restartCount(0)
                            .state(new V1ContainerState().terminated(new V1ContainerStateTerminated()
                                    .exitCode(0)
                                    .startedAt(OffsetDateTime.ofInstant(started, ZoneOffset.UTC))
                                    .finishedAt(OffsetDateTime.ofInstant(finished, ZoneOffset.UTC))
                                    .message(summaryJson))))));
            fixture.overridePod = terminatedPod;

            // Build completed k6 JSON log > 300 KiB (> 256 KiB live-log cap) with 5s warmup + 25s measured p99 breach (11.5ms > 5ms).
            StringBuilder completedLog = new StringBuilder();
            for (int s = 0; s < 5; s++) {
                Instant ts = started.plusSeconds(s);
                completedLog.append(ts).append(" ").append(point("http_reqs", ts, 1.0, "200", ""));
                completedLog.append(ts).append(" ").append(point("http_req_duration", ts, 2.0, "200", ""));
            }
            for (int i = 0; i < 600; i++) {
                Instant ts = started.plusMillis(5000 + i * 40L);
                completedLog.append(ts).append(" ").append(point("http_reqs", ts, 1.0, "200", ""));
                completedLog.append(ts).append(" ").append(point("http_req_duration", ts, i >= 590 ? 11.5 : 2.8, "200", ""));
                completedLog.append(ts).append(" ").append(point("iterations", ts, 1.0, "200", ""));
                completedLog.append(ts).append(" {\"type\":\"Point\",\"metric\":\"checks\",\"data\":{\"time\":\"" + ts + "\",\"value\":1,\"tags\":{\"scenario\":\"trial\"}}}\n");
            }
            for (int s = 0; s < 30; s++) {
                Instant ts = started.plusSeconds(s);
                completedLog.append(ts).append(" {\"metric\":\"vus_max\",\"type\":\"Point\",\"data\":{\"time\":\"" + ts + "\",\"value\":1,\"tags\":{}}}\n");
            }
            var bounds = snapshots.get(snapshotId).inputs().executionBounds();
            for (int s : new int[]{8, 23}) {
                generatorHealth.record(run, new GeneratorHealthCollector.Sample(started.plusSeconds(s + 2), started.plusSeconds(s), "pod-uid",
                        bounds.generatorCpuMillicores() * 0.5, bounds.generatorMemoryMiB() * 0.25, GeneratorHealthCollector.State.READY));
            }
            String largeCompletedLog = completedLog.toString();
            assertThat(largeCompletedLog.getBytes(StandardCharsets.UTF_8).length).isGreaterThan(300_000);
            fixture.metricLogOverride = largeCompletedLog;

            // 1. Prove Access.READ strictly rejects /log requests at the real OkHttp interceptor.
            var readScope = new ExecutionClusterClients.Scope(targetId, 1, "loadpilot-runners", run.workerName(), jobUid, ExecutionClusterClients.Access.READ);
            try (var readSession = realClients.openBound(readScope, binding)) {
                var core = new CoreV1Api(readSession.client());
                assertThatThrownBy(() -> core.readNamespacedPodLog(terminatedPod.getMetadata().getName(), "loadpilot-runners")
                        .container("k6").follow(false).previous(false).timestamps(true).limitBytes(K6MeasurementWindow.MAX_LOG_BYTES).execute())
                        .hasMessageContaining("scope rejected");
            }

            // 2. Simulate whole-run summary ALREADY saved earlier without a verdict (retry scenario!).
            var parsedSummary = new K6TerminalSummary(json).parse(summaryJson,
                    new RunDispatch.Ticket(runId, snapshotId, run.revision(), run.attemptId(), run.shardId(), savedPlan.submitOperationId(), run.workerName(), run.maximumSeconds(), run.deadlineAt()),
                    executionPlans.workerJob(run));
            runResults.record(runId, run.revision(), jobUid, new K6TerminalSummary.Collected(terminatedPod.getMetadata().getUid(), started, finished, 0, parsedSummary));
            assertThat(measurements.find(runId)).isNull();

            // 3. Call WorkerResultService.collect(runId) -> must NOT short-circuit; must read >300 KiB completed logs via Access.METRICS and persist FAIL verdict!
            var saved = workerResultService.collect(runId);
            assertThat(saved).isNotNull();
            var persistedVerdict = measurements.find(runId);
            assertThat(persistedVerdict).isNotNull();
            assertThat(persistedVerdict.outcome().name()).isEqualTo("FAIL");
            assertThat(persistedVerdict.evidence().warmupExcluded()).isTrue();
            assertThat(persistedVerdict.evidence().totalRequests()).isEqualTo(600L);
            assertThat(persistedVerdict.evidence().checksPassed()).isEqualTo(600L);
            assertThat(persistedVerdict.evidence().droppedIterations()).isZero();
            var generator = persistedVerdict.evidence().generatorHealth();
            assertThat(generator.state()).isEqualTo(GeneratorHealth.State.HEALTHY);
            assertThat(generator.readings()).isEqualTo(2);
            assertThat(persistedVerdict.evidence().generatorCpuUtilizationRatio()).isEqualTo(0.5);
            assertThat(persistedVerdict.evidence().generatorMemoryUtilizationRatio()).isEqualTo(0.25);
            assertThat(generator.peakAllocatedVUs()).isEqualTo(1L);
            assertThat(generator.vuLimitReached()).isFalse();
            assertThat(fixture.requests).anyMatch(req -> req.contains("/log?") && req.contains("limitBytes=" + K6MeasurementWindow.MAX_LOG_BYTES));

            // 4. Verdict detail endpoint returns HTTP 200 with persisted FAIL verdict.
            mvc.perform(get("/api/experiments/runs/" + runId + "/verdict"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.outcome").value("FAIL"))
                    .andExpect(jsonPath("$.executionStatus").value("COMPLETED"));
        }
    }

    @Test
    void latestRunChatGroundsProviderWithSavedFactsAndScriptDraftNamesUnsupportedMethod() throws Exception {
        UUID snapshotId = createFinalizedSnapshot("Catalog chat grounding", 2, SloPolicy.Percentile.P99, 5);
        String sha256 = snapshots.get(snapshotId).sha256();
        String runBody = mvc.perform(post("/api/experiments/runs").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(startReq(snapshotId, sha256, UUID.randomUUID(), false))))
                .andExpect(status().isAccepted())
                .andReturn().getResponse().getContentAsString();
        UUID runId = UUID.fromString(json.readTree(runBody).path("id").asText());
        var run = runs.get(runId);

        // Persist a whole-run summary directly so latest-run chat has saved metrics.
        Instant started = Instant.now().minusSeconds(45).truncatedTo(ChronoUnit.SECONDS);
        Instant finished = started.plusSeconds(41);
        runs.claimSubmission(runId);
        var candidate = executionPreflight.prepare(runId);
        var savedPlan = executionPreflight.persist(runId, candidate.plan().sha256(), candidate.destination(), "admin");
        db.update("UPDATE experiment_attempt SET worker_uid='job-uid-1', worker_state='SUCCEEDED' WHERE id=?", run.attemptId());
        db.update("UPDATE experiment_operation SET status='CONFIRMED' WHERE id=?", savedPlan.submitOperationId());
        db.update("UPDATE experiment_run SET status='COMPLETED' WHERE id=?", runId);
        run = runs.get(runId);
        var summaryObj = new K6TerminalSummary.Summary(
                K6TerminalSummary.FIRST_SCHEMA, runId, run.attemptId(), run.shardId(),
                sha256, snapshots.get(snapshotId).inputs().scenario().script().sha256(),
                40007.0, 121L, 0.0, 121L, 0L,
                new K6TerminalSummary.DurationMs(1.5, 12.0, 3.0, 2.8, 5.1, 6.63, 10.29));
        var parsedSummary = new K6TerminalSummary(json).parse(json.writeValueAsString(summaryObj),
                new RunDispatch.Ticket(runId, snapshotId, run.revision(), run.attemptId(), run.shardId(), savedPlan.submitOperationId(), run.workerName(), run.maximumSeconds(), run.deadlineAt()),
                executionPlans.workerJob(run));
        runResults.record(runId, run.revision(), "job-uid-1", new K6TerminalSummary.Collected("pod-uid-1", started, finished, 0, parsedSummary));

        when(provider.advise(any())).thenReturn("Latest run recorded 121 requests with p95 6.63 ms and p99 10.29 ms.");
        UUID chatId = UUID.randomUUID();
        mvc.perform(post("/api/assistant/conversations/" + chatId + "/messages").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(new AssistantApi.Message(UUID.randomUUID(), 0, "What do my latest run results show?", AssistantApi.Task.ASK, null))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.turn.reply.suggestion").value(containsString("121")));

        var reqCaptor = ArgumentCaptor.forClass(AssistantProvider.Request.class);
        verify(provider).advise(reqCaptor.capture());
        String facts = reqCaptor.getValue().facts();
        assertThat(facts)
                .contains("121")
                .contains("6.63")
                .contains("10.29")
                .contains("p99 <= 5 ms")
                .doesNotContain(runId.toString());

        // Generic "Analyze my latest run" phrasing must also resolve the latest run and forward savedFacts.
        mvc.perform(post("/api/assistant/conversations/" + UUID.randomUUID() + "/messages").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(new AssistantApi.Message(UUID.randomUUID(), 0, "Analyze my latest run", AssistantApi.Task.ASK, null))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.turn.reply.links[0].recordId").value(runId.toString()))
                .andExpect(jsonPath("$.turn.reply.suggestion").value(containsString("121")));

        // Analysis when post-warmup window is configured but not captured must emit CAPTURE_OR_PERSISTENCE_FAILED and CHECK_MEASUREMENT_CAPTURE.
        when(provider.analyzeRun(any(), any())).thenReturn("{\"findings\":[{\"hypothesis\":\"Capture missed post-warm-up logs.\",\"suggestedCheck\":\"Check terminal log scope.\",\"evidenceIds\":[\"WHOLE_RUN\"],\"suggestedChange\":\"CHECK_MEASUREMENT_CAPTURE\"}]}");
        mvc.perform(post("/api/assistant/conversations/" + UUID.randomUUID() + "/analysis").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(new AssistantApi.AnalysisRequest(UUID.randomUUID(), 0, runId, null))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.turn.reply.analysis.sloContext.evidenceGapKind").value("CAPTURE_OR_PERSISTENCE_FAILED"))
                .andExpect(jsonPath("$.turn.reply.analysis.observations[0].podSpanSeconds").value(41.0))
                .andExpect(jsonPath("$.turn.reply.analysis.observations[0].k6DurationSeconds").value(40.007))
                .andExpect(jsonPath("$.turn.reply.analysis.observations[0].rateDenominator").value("k6_duration_seconds"))
                .andExpect(jsonPath("$.turn.reply.analysis.findings[0].suggestedChange").value("CHECK_MEASUREMENT_CAPTURE"));

        // Unsupported POST script draft goal must explicitly name HTTP POST and valid GET/HEAD methods.
        when(provider.proposeScript(any(), any())).thenReturn("{\"method\":\"UNSUPPORTED\",\"expectedStatus\":null}");
        mvc.perform(post("/api/assistant/script-draft").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(Map.of(
                                "goal", "Send a POST request to /orders expecting 201",
                                "targetId", targetId.toString(),
                                "requestTimeoutMs", 2000))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.source").doesNotExist())
                .andExpect(jsonPath("$.errors[0]").value(allOf(
                        containsString("HTTP POST is not supported"),
                        containsString("GET or HEAD"))));
    }

    @Test
    void lp12ExperimentLibraryReturnsTrueProjectScopedTotalsBeyondFiveAndExcludesDerivedTrialSnapshots() throws Exception {
        String nsA = "proj-a-" + UUID.randomUUID().toString().substring(0, 6);
        String nsB = "proj-b-" + UUID.randomUUID().toString().substring(0, 6);
        var targetA = targets.create(new TargetInput("SvcA " + nsA, "https://a.invalid", "STAGING", nsA, "dep-a", "app", "c", "m", null), "admin");
        var targetB = targets.create(new TargetInput("SvcB " + nsB, "https://b.invalid", "STAGING", nsB, "dep-b", "app", "c", "m", null), "admin");
        var scenario = scenarios.save(null, new ScenarioApi.Input("LibScript " + nsA, "export default function() {}", null), "admin");
        UUID valId = UUID.randomUUID();
        db.update("INSERT INTO scenario_validation(id, scenario_id, version, sha256, syntax_valid, policy_accepted, policy_version, parser_version, findings, created_by) VALUES (?,?,?,?, true, true, 'static-review-v1', '8.19.0', '[]'::jsonb, 'admin')",
                valId, scenario.scenarioId(), scenario.version(), scenario.sha256());
        db.update("INSERT INTO scenario_approval(id, scenario_id, version, sha256, validation_id, policy_version, parser_version, approved_by) VALUES (?,?,?,?,?, 'static-review-v1', '8.19.0', 'admin')",
                UUID.randomUUID(), scenario.scenarioId(), scenario.version(), scenario.sha256(), valId);

        var settings = new ExperimentSettingsApi.Settings(1, 20, 30, 5, 250, 0.01, 1, 3, 300);
        var bounds = new ExecutionBounds(null, 10, 20, 1, 250, 256, 2000, 30, 10, 1);
        var profile = new LoadProfile(LoadProfile.Mode.SINGLE_RUN, LoadProfile.Shape.STEADY, 5, List.of(new LoadProfile.Stage(30, 5)), 25);
        var slo = new SloPolicy(SloPolicy.Percentile.P95, 250, 0.01, SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR, null, null, null, List.of());

        ExperimentSnapshots.Snapshot lastA = null;
        for (int i = 0; i < 7; i++) {
            var draft = drafts.save(null, new ExperimentDrafts.Input(targetA.id(), settings, null, scenario.scenarioId(), scenario.version(), bounds, profile, slo, "A-" + i), "admin");
            var rev = snapshots.preview(draft.id());
            lastA = snapshots.finalizeInputs(draft.id(), new ExperimentSnapshots.Finalize(draft.revision(), rev.sha256(), true), "admin");
        }
        // Derive a trial snapshot under project A: it MUST NOT inflate user Saved inputs total!
        snapshots.deriveSingleRunTrial(lastA.id(), 5, "Trial 1", "admin");

        for (int i = 0; i < 2; i++) {
            var draft = drafts.save(null, new ExperimentDrafts.Input(targetB.id(), settings, null, scenario.scenarioId(), scenario.version(), bounds, profile, slo, "B-" + i), "admin");
            var rev = snapshots.preview(draft.id());
            snapshots.finalizeInputs(draft.id(), new ExperimentSnapshots.Finalize(draft.revision(), rev.sha256(), true), "admin");
        }

        // Page size 5 in project A must return 5 items, hasMore=true, AND true total=7 (not truncated to 5!)
        mvc.perform(get("/api/experiments/library?kind=SNAPSHOTS&limit=5&offset=0&project=" + nsA))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.items.length()").value(5))
                .andExpect(jsonPath("$.hasMore").value(true))
                .andExpect(jsonPath("$.total").value(7));

        mvc.perform(get("/api/experiments/library?kind=SNAPSHOTS&limit=5&offset=0&project=" + nsB))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.items.length()").value(2))
                .andExpect(jsonPath("$.hasMore").value(false))
                .andExpect(jsonPath("$.total").value(2));
    }

    private static String point(String metric, Instant time, double value, String status, String errorCode) {
        return "{\"type\":\"Point\",\"metric\":\"" + metric + "\",\"data\":{\"time\":\"" + time
                + "\",\"value\":" + value + ",\"tags\":{\"scenario\":\"trial\",\"status\":\"" + status
                + "\",\"error_code\":\"" + errorCode + "\"}}}\n";
    }
}
