package dev.loadpilot;

import dev.loadpilot.experiments.*;
import dev.loadpilot.measurements.MeasurementEvidence;
import dev.loadpilot.optimization.*;
import dev.loadpilot.optimization.OptimizationModels.*;
import dev.loadpilot.scenarios.*;
import dev.loadpilot.targets.*;
import dev.loadpilot.workloads.*;
import dev.loadpilot.workloads.WorkloadModels.*;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.transaction.annotation.Transactional;
import static org.assertj.core.api.Assertions.*;
import static org.springframework.security.test.context.support.WithMockUser.*;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@SpringBootTest(properties = {
        "platform.username=admin", "platform.password=integration-test-password-123",
        "spring.datasource.url=${TEST_DATABASE_URL:jdbc:postgresql://127.0.0.1:5432/loadpilot_test}",
        "spring.datasource.username=${TEST_DATABASE_USER:loadpilot_test}",
        "spring.datasource.password=${TEST_DATABASE_PASSWORD}"
})
@AutoConfigureMockMvc
@WithMockUser(username = "admin", roles = "OPERATOR")
@Transactional
class OptimizationIntegrationTest {
    @Autowired MockMvc mvc;
    @Autowired JdbcTemplate db;
    @Autowired TargetStore targets;
    @Autowired ScenarioStore scenarios;
    @Autowired ExperimentDrafts.Store drafts;
    @Autowired ExperimentSnapshots.Store snapshots;
    @Autowired OptimizationService optimizations;
    @Autowired WorkloadControlService workloads;

    @Test
    void comparesMultipleFeasibleCandidatesAtCommonLoadAndRestoresOriginalFields() throws Exception {
        var snap = createSnapshot();
        var port = new WorkloadControlIntegrationTest.FakeWorkloadPort();
        port.fields = new ControlledFields(2, 750, 750);
        port.readyReplicas = 2;

        var policy = new Policy(
                250, 1000, 250, 1, 4, 1, 50,
                CpuPolicy.COUPLED_REQUEST_AND_LIMIT,
                SidecarAccounting.TARGET_CONTAINER_ONLY, 0,
                Objective.MIN_TOTAL_ALLOCATED_CPU_MILLICORES,
                TieBreakOrder.FEWER_REPLICAS_THEN_LOWER_P95_THEN_STABLE_ID,
                6, 3);

        var result = optimizations.execute(snap.id(), policy, "opt-controller-1", port,
                (candidate, load) -> {
                    int totalCpu = candidate.replicas() * candidate.cpuMillicores();
                    double p95 = totalCpu >= 1000 ? 120.0 : 480.0; // Threshold is 250ms
                    return validEvidence(snap.id(), load, p95, totalCpu >= 1000 ? 1L : 80L);
                },
                () -> false, "admin");

        assertThat(result.summary().status()).isEqualTo("COMPLETED");
        assertThat(result.summary().restorationState()).isEqualTo(RestorationState.RESTORED);
        assertThat(result.rankedFeasible().size()).isGreaterThanOrEqualTo(2);
        assertThat(result.summary().bestAllocatedCpuMillicores()).isEqualTo(1000);
        // Original fields MUST be restored on exit (no permanent promotion!)
        assertThat(port.fields).isEqualTo(new ControlledFields(2, 750, 750));
        assertThat(workloads.getLease(snap.inputs().target().id()).status()).isEqualTo(LeaseStatus.RELEASED);

        mvc.perform(get("/api/experiments/optimizations/" + result.summary().id()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.summary.restorationState").value("RESTORED"))
                .andExpect(jsonPath("$.summary.bestAllocatedCpuMillicores").value(1000));
    }

    @Test
    void cancellationMidSearchRestoresOriginalsAndPreservesPartialCandidates() {
        var snap = createSnapshot();
        var port = new WorkloadControlIntegrationTest.FakeWorkloadPort();
        port.fields = new ControlledFields(2, 500, 500);
        port.readyReplicas = 2;
        var calls = new AtomicInteger();

        var policy = new Policy(
                250, 1000, 250, 1, 4, 1, 50,
                CpuPolicy.COUPLED_REQUEST_AND_LIMIT,
                SidecarAccounting.TARGET_CONTAINER_ONLY, 0,
                Objective.MIN_TOTAL_ALLOCATED_CPU_MILLICORES,
                TieBreakOrder.FEWER_REPLICAS_THEN_LOWER_P95_THEN_STABLE_ID,
                6, 3);

        var result = optimizations.execute(snap.id(), policy, "opt-controller-2", port,
                (candidate, load) -> validEvidence(snap.id(), load, 110.0, 1L),
                () -> calls.incrementAndGet() > 1, "admin");

        assertThat(result.summary().status()).isEqualTo("CANCELLED");
        assertThat(result.summary().conclusion()).isEqualTo(Conclusion.CANCELLED);
        assertThat(result.candidates()).hasSize(1);
        assertThat(result.summary().restorationState()).isEqualTo(RestorationState.RESTORED);
        assertThat(port.fields).isEqualTo(new ControlledFields(2, 500, 500));
    }

    @Test
    void lp02ReadinessRequiresTargetMutationGrantStartFailsClosedAndReconcileRestoresOrphanedSession() throws Exception {
        var snap = createSnapshot();
        // Without a target mutation grant, readiness reports MUTATION_GRANT_REQUIRED and POST fails closed (403)
        mvc.perform(get("/api/experiments/optimizations/readiness?snapshotId=" + snap.id()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.ready").value(false))
                .andExpect(jsonPath("$.mutationGrantConfigured").value(false));

        String body = """
                {
                  "snapshotId": "%s",
                  "authorizedDeploymentUid": "uid-1",
                  "authorizedContainer": "app",
                  "mutationAuthorized": true,
                  "policy": {
                    "minCpuMillicores": 250, "maxCpuMillicores": 1000, "cpuStepMillicores": 250,
                    "minReplicas": 1, "maxReplicas": 4, "replicaStep": 1, "requiredLoadRate": 50,
                    "cpuPolicy": "COUPLED_REQUEST_AND_LIMIT",
                    "sidecarAccounting": "TARGET_CONTAINER_ONLY", "fixedSidecarCpuMillicores": 0,
                    "objective": "MIN_TOTAL_ALLOCATED_CPU_MILLICORES",
                    "tieBreakOrder": "FEWER_REPLICAS_THEN_LOWER_P95_THEN_STABLE_ID",
                    "maximumCandidates": 4, "stagnationLimit": 2
                  }
                }
                """.formatted(snap.id());
        mvc.perform(post("/api/experiments/optimizations").with(csrf()).contentType("application/json").content(body))
                .andExpect(status().isForbidden());

        // Orphaned ACTIVE session reconciliation restores original controlled fields and releases lock
        var port = new WorkloadControlIntegrationTest.FakeWorkloadPort();
        port.fields = new ControlledFields(2, 500, 500);
        port.readyReplicas = 2;
        var wk = workloads.acquireAndSnapshot(snap.inputs().target().id(), "crashed-controller", 600, port, "admin");
        workloads.applyCandidate(wk.id(), wk.fencingGeneration(), ControlledFields.coupled(1, 250), port, "admin");
        assertThat(port.fields).isEqualTo(new ControlledFields(1, 250, 250));

        UUID orphanedId = UUID.randomUUID();
        var policyJson = """
                {"minCpuMillicores":250,"maxCpuMillicores":1000,"cpuStepMillicores":250,"minReplicas":1,"maxReplicas":4,"replicaStep":1,"requiredLoadRate":50,"cpuPolicy":"COUPLED_REQUEST_AND_LIMIT","sidecarAccounting":"TARGET_CONTAINER_ONLY","fixedSidecarCpuMillicores":0,"objective":"MIN_TOTAL_ALLOCATED_CPU_MILLICORES","tieBreakOrder":"FEWER_REPLICAS_THEN_LOWER_P95_THEN_STABLE_ID","maximumCandidates":4,"stagnationLimit":2}
                """;
        db.update("""
                INSERT INTO optimization_session
                    (id, snapshot_id, target_id, workload_session_id, status, algorithm_version, policy_json, conclusion, restoration_state, created_by)
                VALUES (?, ?, ?, ?, 'ACTIVE', 'optimizer-coordinate-v1', ?, 'CONTINUE', 'PENDING', 'admin')
                """, orphanedId, snap.id(), snap.inputs().target().id(), wk.id(), policyJson);

        var reconciled = optimizations.reconcileAfterRestart(orphanedId, port, "admin");
        assertThat(reconciled.summary().status()).isEqualTo("FAILED");
        assertThat(reconciled.summary().restorationState()).isEqualTo(RestorationState.RESTORED);
        assertThat(port.fields).isEqualTo(new ControlledFields(2, 500, 500));
    }

    private static MeasurementEvidence validEvidence(UUID snapshotId, int load, double p95Ms, long failed) {
        Instant start = Instant.parse("2026-12-10T14:00:10Z");
        Instant end = Instant.parse("2026-12-10T14:00:40Z");
        long total = load * 30L;
        return new MeasurementEvidence(
                UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(), snapshotId,
                "k6+prometheus", "MEASUREMENT_WINDOW_EXCLUDING_WARMUP",
                start, end, end.plusSeconds(3), true, 30.0, 1.0, 3L,
                (double) load, "iterations/s", (double) load, total, failed, total, 0L,
                false, 0.25, 0.3, p95Ms * 0.85, p95Ms, p95Ms * 1.2,
                350.0, 128.0, "prometheus", true, true);
    }

    private ExperimentSnapshots.Snapshot createSnapshot() {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        var target = targets.create(new TargetInput(
                "OptSvc " + suffix, "http://opt-" + suffix + ".local:8080", "STAGING",
                "ns-" + suffix, "opt-" + suffix, "app", "cred-ref", "prom-ref", null), "admin");
        var scenario = scenarios.save(null, new ScenarioApi.Input(
                "OptScript " + suffix, "import http from 'k6/http'; export default function() { http.get('http://opt.local/health', { timeout: '2s', redirects: 0 }); }", null), "admin");
        UUID valId = UUID.randomUUID();
        db.update("INSERT INTO scenario_validation(id, scenario_id, version, sha256, syntax_valid, policy_accepted, policy_version, parser_version, findings, created_by) VALUES (?,?,?,?, true, true, 'static-review-v1', '8.19.0', '[]'::jsonb, 'admin')",
                valId, scenario.scenarioId(), scenario.version(), scenario.sha256());
        db.update("INSERT INTO scenario_approval(id, scenario_id, version, sha256, validation_id, policy_version, parser_version, approved_by) VALUES (?,?,?,?,?, 'static-review-v1', '8.19.0', 'admin')",
                UUID.randomUUID(), scenario.scenarioId(), scenario.version(), scenario.sha256(), valId);

        var settings = new ExperimentSettingsApi.Settings(10, 100, 30, 5, 250, 0.02, 1, 10, 600);
        var bounds = new ExecutionBounds(5, 50, 50, 1, 250, 256, 2000, 15, 10, 2);
        var profile = new LoadProfile(LoadProfile.Mode.ADAPTIVE_LOAD, LoadProfile.Shape.STEADY, null, List.of(), 25);
        var slo = new SloPolicy(SloPolicy.Percentile.P95, 250, 0.02,
                SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR, null, null, null, List.of());

        var draft = drafts.save(null, new ExperimentDrafts.Input(
                target.id(), settings, null, scenario.scenarioId(), scenario.version(), bounds, profile, slo), "admin");
        var preview = snapshots.preview(draft.id());
        return snapshots.finalizeInputs(draft.id(), new ExperimentSnapshots.Finalize(draft.revision(), preview.sha256(), true), "admin");
    }
}
