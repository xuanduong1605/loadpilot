package dev.loadpilot;

import dev.loadpilot.experiments.*;
import dev.loadpilot.scenarios.*;
import dev.loadpilot.targets.*;
import dev.loadpilot.workloads.*;
import dev.loadpilot.workloads.WorkloadModels.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.transaction.annotation.Transactional;
import static org.assertj.core.api.Assertions.*;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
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
class MaintenanceAndRecoveryIntegrationTest {
    @Autowired MockMvc mvc;
    @Autowired JdbcTemplate db;
    @Autowired TargetStore targets;
    @Autowired ScenarioStore scenarios;
    @Autowired ExperimentDrafts.Store drafts;
    @Autowired ExperimentSnapshots.Store snapshots;
    @Autowired RunIntents runs;
    @Autowired MaintenanceLockService maintenance;
    @Autowired WorkloadControlService workloads;

    @Test
    void maintenanceLockAndExperimentStartAreMutuallyExclusiveAndStartupReconcilesLeases() throws Exception {
        // Isolate from any non-transactional runs left in the shared test DB by earlier test classes (rolled back on test exit).
        db.update("DELETE FROM experiment_worker_preparation");
        db.update("UPDATE experiment_run SET status = 'COMPLETED' WHERE status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')");
        db.update("UPDATE workload_mutation_session SET restoration_state = 'RESTORED' WHERE restoration_state NOT IN ('NOT_REQUIRED', 'RESTORED')");
        var snap = createSnapshot();

        // 1. Acquire maintenance lock when idle -> succeeds
        mvc.perform(post("/api/system/maintenance/acquire").with(csrf())
                        .contentType("application/json")
                        .content("{\"ownerId\":\"deploy-42\",\"reason\":\"release upgrade\",\"ttlSeconds\":300}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.locked").value(true))
                .andExpect(jsonPath("$.ownerId").value("deploy-42"));

        // 2. Starting an experiment while maintenance lock is held is atomically rejected (409)
        assertThatThrownBy(() -> runs.reserve(new RunIntents.Start(snap.id(), UUID.randomUUID(), snap.sha256(), true), "admin"))
                .isInstanceOf(ExperimentDrafts.Problem.class)
                .hasMessageContaining("maintenance lock");

        // 3. Release maintenance lock -> run reservation succeeds
        mvc.perform(post("/api/system/maintenance/release").with(csrf())
                        .contentType("application/json")
                        .content("{\"ownerId\":\"deploy-42\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.locked").value(false));

        var run = runs.reserve(new RunIntents.Start(snap.id(), UUID.randomUUID(), snap.sha256(), true), "admin");

        // 4. While active run exists, acquiring maintenance lock is rejected (409)
        assertThatThrownBy(() -> maintenance.acquire("deploy-43", "hotfix", 300, "admin"))
                .isInstanceOf(ExperimentDrafts.Problem.class)
                .hasMessageContaining("active/unresolved run");

        // 5. Simulate unresolved workload mutation and run startup reconciliation -> elevates ACTIVE lease to RECOVERY_LOCKED
        var port = new WorkloadControlIntegrationTest.FakeWorkloadPort();
        var wk = workloads.acquireAndSnapshot(snap.inputs().target().id(), "crashed-ctrl", 300, port, "admin");
        workloads.applyCandidate(wk.id(), wk.fencingGeneration(), ControlledFields.coupled(3, 750), port, "admin");
        assertThat(workloads.getLease(snap.inputs().target().id()).status()).isEqualTo(LeaseStatus.ACTIVE);

        var reconciled = maintenance.reconcileOnStartup();
        assertThat(reconciled.nonTerminalRuns()).isGreaterThanOrEqualTo(1);
        assertThat(reconciled.unresolvedWorkloadSessions()).isGreaterThanOrEqualTo(1);
        assertThat(reconciled.leasesLockedForRecovery()).isGreaterThanOrEqualTo(1);
        assertThat(reconciled.safeForNewStarts()).isFalse();
        assertThat(workloads.getLease(snap.inputs().target().id()).status()).isEqualTo(LeaseStatus.RECOVERY_LOCKED);
    }

    private ExperimentSnapshots.Snapshot createSnapshot() {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        var target = targets.create(new TargetInput(
                "MaintSvc " + suffix, "http://maint-" + suffix + ".local:8080", "STAGING",
                "ns-" + suffix, "maint-" + suffix, "app", "cred-ref", "prom-ref", null), "admin");
        var scenario = scenarios.save(null, new ScenarioApi.Input(
                "MaintScript " + suffix, "import http from 'k6/http'; export default function() { http.get('http://maint.local/health', { timeout: '2s', redirects: 0 }); }", null), "admin");
        UUID valId = UUID.randomUUID();
        db.update("INSERT INTO scenario_validation(id, scenario_id, version, sha256, syntax_valid, policy_accepted, policy_version, parser_version, findings, created_by) VALUES (?,?,?,?, true, true, 'static-review-v1', '8.19.0', '[]'::jsonb, 'admin')",
                valId, scenario.scenarioId(), scenario.version(), scenario.sha256());
        db.update("INSERT INTO scenario_approval(id, scenario_id, version, sha256, validation_id, policy_version, parser_version, approved_by) VALUES (?,?,?,?,?, 'static-review-v1', '8.19.0', 'admin')",
                UUID.randomUUID(), scenario.scenarioId(), scenario.version(), scenario.sha256(), valId);

        var settings = new ExperimentSettingsApi.Settings(10, 50, 30, 5, 250, 0.02, 1, 5, 300);
        var bounds = new ExecutionBounds(null, 50, 50, 1, 250, 256, 2000, 15, 10, 1);
        var profile = new LoadProfile(LoadProfile.Mode.SINGLE_RUN, LoadProfile.Shape.STEADY, 20,
                List.of(new LoadProfile.Stage(30, 20)), 25);
        var slo = new SloPolicy(SloPolicy.Percentile.P95, 250, 0.02,
                SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR, null, null, null, List.of());

        var draft = drafts.save(null, new ExperimentDrafts.Input(
                target.id(), settings, null, scenario.scenarioId(), scenario.version(), bounds, profile, slo), "admin");
        var preview = snapshots.preview(draft.id());
        return snapshots.finalizeInputs(draft.id(), new ExperimentSnapshots.Finalize(draft.revision(), preview.sha256(), true), "admin");
    }
}
