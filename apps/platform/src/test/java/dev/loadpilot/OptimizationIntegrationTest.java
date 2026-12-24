package dev.loadpilot;

import dev.loadpilot.experiments.*;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.integrations.*;
import dev.loadpilot.integrations.k6.ExecutionSourcePolicy;
import dev.loadpilot.measurements.SloVerdict;
import dev.loadpilot.optimization.*;
import dev.loadpilot.optimization.OptimizationModels.*;
import dev.loadpilot.scenarios.*;
import dev.loadpilot.targets.*;
import dev.loadpilot.workloads.*;
import dev.loadpilot.workloads.WorkloadModels.*;
import java.time.Duration;
import java.time.Instant;
import java.util.*;
import java.util.function.BiFunction;
import org.junit.jupiter.api.*;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;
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
class OptimizationIntegrationTest {
    @Autowired MockMvc mvc;
    @Autowired JdbcTemplate db;
    @Autowired TargetStore targets;
    @Autowired ScenarioStore scenarios;
    @Autowired ExperimentDrafts.Store drafts;
    @Autowired ExperimentSnapshots.Store snapshots;
    @Autowired WorkloadControlService workloads;

    @Autowired RunIntents runs;
    @Autowired ObjectMapper json;
    @Autowired PlatformTransactionManager transactions;

    private static final OptimizationRunner.Timing PATIENT = new OptimizationRunner.Timing(Duration.ofMinutes(5), Duration.ofMinutes(5), Duration.ZERO, Duration.ofMinutes(2));
    /** Another process, long after the owner was last heard. */
    private static final OptimizationRunner.Timing LATER = new OptimizationRunner.Timing(Duration.ofMinutes(5), Duration.ofMinutes(5), Duration.ZERO, Duration.ofSeconds(-1));
    private static final OptimizationRunner.Timing IMPATIENT = new OptimizationRunner.Timing(Duration.ofSeconds(-1), Duration.ofSeconds(-1), Duration.ZERO, Duration.ofMinutes(2));

    private final WorkloadControlIntegrationTest.FakeWorkloadPort port = new WorkloadControlIntegrationTest.FakeWorkloadPort();
    private final Access access = new Access();
    private final Tests tests = new Tests();
    private ExperimentSnapshots.Snapshot snapshot;
    private OptimizationService service;
    private OptimizationRunner runner;

    private final class Access implements OptimizationService.TargetMutationAdapter {
        Instant expires;
        ConnectionProblem refusal;
        public boolean isConfiguredFor(UUID target, String namespace, String deployment, String container) { return true; }
        public String permissionProblem(UUID target) { return null; }
        public Instant permissionExpiresAt(UUID target) { return expires; }
        public WorkloadPort openPort(UUID target, String namespace, String deployment, String container, String uid) {
            if (refusal != null) throw refusal;
            return port;
        }
    }

    /** Reserves real runs, then answers from a rule about the settings that were live when the test started. */
    private final class Tests implements TrialRuns {
        String notReady;
        boolean running;
        BiFunction<ControlledFields, Integer, SloVerdict.Outcome> rule = (fields, test) ->
                fields.replicas() * fields.cpuRequestMillicores() >= 1000 ? SloVerdict.Outcome.PASS : SloVerdict.Outcome.FAIL;
        final Map<UUID, ControlledFields> measured = new LinkedHashMap<>();
        final List<UUID> stopped = new ArrayList<>();
        public void requireReady(UUID snapshotId, String actor) { if (notReady != null) throw new NotYet(notReady); }
        public UUID start(UUID snapshotId, UUID key, String label, String actor) {
            var saved = snapshots.get(snapshotId);
            assertThat(saved.inputs().measurementRate()).isEqualTo(50);
            var run = runs.reserve(new RunIntents.Start(snapshotId, key, saved.sha256(), true, true, null, label), actor);
            measured.put(run.id(), port.fields);
            if (!running) runs.stop(run.id(), actor);
            return run.id();
        }
        public Result result(UUID runId) {
            if (running) return null;
            var fields = measured.get(runId);
            int test = (int) measured.values().stream().filter(fields::equals).count();
            return new Result(rule.apply(fields, test), 100.0 + test, 0.001, 50.0, "measured");
        }
        public void stop(UUID key, String actor) { stopped.add(key); var run = runs.findRequest(key); if (run != null) runs.stop(run, actor); }
    }

    @BeforeEach
    void prepare() {
        snapshot = createSnapshot();
        port.fields = new ControlledFields(2, 750, 750);
        var workload = mock(Inspection.class, RETURNS_DEEP_STUBS);
        when(workload.workload().uid()).thenReturn(port.uid);
        when(workload.pods()).thenReturn(List.of());
        var inspector = mock(SystemInspector.class);
        when(inspector.resources(any())).thenReturn(workload);
        var workers = mock(WorkerConnections.class);
        when(workers.check(any())).thenReturn(new WorkerCredentialVerifier.Check(WorkerCredentialVerifier.State.READY, "ready", null, false));
        service = new OptimizationService(db, snapshots, workloads, json, transactions, inspector, workers, mock(ExecutionSourcePolicy.class), runs, access, true);
        runner = runner(service.owner(), PATIENT);
    }

    /** These tests commit, so leave nothing that other tests would see as unresolved. */
    @AfterEach
    void close() {
        db.update("UPDATE optimization_session SET phase = 'FINISHED' WHERE target_id = ?", target());
        db.update("UPDATE workload_mutation_session SET restoration_state = 'RESTORED' WHERE target_id = ?", target());
        db.update("UPDATE workload_lease SET status = 'RELEASED' WHERE target_id = ?", target());
        db.queryForList("SELECT id FROM experiment_run WHERE target_id = ?", UUID.class, target()).forEach(id -> runs.stop(id, "admin"));
    }

    @Test
    void measuresEverySetupAtTheSameLoadWithBestOfThreeAndRestores() {
        // The second test of the original setup disagrees, so a third one decides.
        tests.rule = (fields, test) -> fields.equals(new ControlledFields(2, 750, 750)) && test == 2 ? SloVerdict.Outcome.FAIL
                : fields.replicas() * fields.cpuRequestMillicores() >= 1000 ? SloVerdict.Outcome.PASS : SloVerdict.Outcome.FAIL;
        var id = start(policy(6), 3600);
        assertThat(port.patches).isZero(); // Starting returns before anything is changed.
        assertThat(service.get(id).summary().status()).isEqualTo("ACTIVE");

        var done = finish(id);
        assertThat(done.summary().status()).isEqualTo("COMPLETED");
        assertThat(done.summary().finishedAt()).isNotNull();
        assertThat(done.summary().bestAllocatedCpuMillicores()).isEqualTo(1000);
        assertThat(done.rankedFeasible()).hasSizeGreaterThanOrEqualTo(2);
        assertThat(done.candidates()).allMatch(c -> c.testedLoadRate() == 50);
        assertThat(done.trials().stream().filter(t -> t.candidateIndex() == 1).map(OptimizationService.Trial::outcome))
                .containsExactly(SloVerdict.Outcome.PASS, SloVerdict.Outcome.FAIL, SloVerdict.Outcome.PASS);
        assertThat(done.candidates().getFirst().measuredP95LatencyMs()).isEqualTo(103.0); // The slowest matching test, not an average.
        assertThat(done.trials().stream().filter(t -> t.candidateIndex() == 2)).hasSize(2);
        assertThat(db.queryForObject("SELECT count(DISTINCT snapshot_id) FROM experiment_run WHERE target_id = ?", Integer.class, target())).isEqualTo(1);
        assertRestored(done, new ControlledFields(2, 750, 750));
    }

    @Test
    void theChangeIsSavedBeforeItIsSent() {
        var seen = new ArrayList<String>();
        port.beforePatch = () -> {
            assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            seen.add(db.queryForObject("SELECT restoration_state || ' ' || (SELECT kind || ' ' || status FROM workload_operation_intent WHERE session_id = w.id ORDER BY created_at DESC LIMIT 1) FROM workload_mutation_session w WHERE target_id = ?", String.class, target()));
        };
        finish(start(policy(2), 3600));
        assertThat(seen).containsExactly("PENDING PATCH_CANDIDATE PENDING", "PENDING PATCH_CANDIDATE PENDING", "RUNNING RESTORE_ORIGINAL PENDING");
    }

    @Test
    void aRestartBeforeDuringOrAfterAChangeRestoresTheService() {
        // Before any change.
        var early = start(policy(4), 3600);
        assertRestored(restart(early), new ControlledFields(2, 750, 750));
        assertThat(port.patches).isZero();

        // The change was saved but never sent, then: it was sent and the answer was lost. Both on the first and on a later setup.
        for (int setup : new int[] {1, 2}) for (boolean sent : new boolean[] {false, true}) {
            var id = start(policy(4), 3600);
            int goal = port.patches + setup;
            Runnable crash = () -> { if (port.patches == (sent ? goal : goal - 1)) throw new Crash(); };
            if (sent) port.afterPatch = crash; else port.beforePatch = crash;
            assertThatThrownBy(() -> { while (true) runner.advance(id); }).isInstanceOf(Crash.class);
            port.beforePatch = port.afterPatch = () -> {};
            var done = restart(id);
            assertThat(done.summary().status()).isEqualTo("FAILED");
            assertThat(done.summary().stopReason()).contains("restarted");
            assertThat(done.candidates()).hasSize(setup - 1);
            assertRestored(done, new ControlledFields(2, 750, 750));
        }
    }

    @Test
    void aSecondProcessLeavesALivingSearchAlone() {
        var id = start(policy(2), 3600);
        until(id, Phase.MEASURING, 2);
        var other = runner("another process", PATIENT);
        int sent = port.patches;
        other.advance(id);
        assertThat(service.get(id).summary().status()).isEqualTo("ACTIVE");
        service.stop(id, "admin");
        other.advance(id);
        assertThat(port.patches).isEqualTo(sent);
        // The owner has been silent for longer than a step can take.
        db.update("UPDATE workload_lease SET heartbeat_at = heartbeat_at - INTERVAL '3 minutes' WHERE target_id = ?", target());
        other.advance(id);
        assertRestored(service.get(id), new ControlledFields(2, 750, 750));
    }

    @Test
    void anUnreachableClusterAfterARestartKeepsTheServiceProtectedUntilItIsRestored() {
        var id = start(policy(4), 3600);
        until(id, Phase.MEASURING, 2);
        var changed = port.fields;
        assertThat(changed).isNotEqualTo(new ControlledFields(2, 750, 750));
        port.failInspect = true;
        var second = runner("another process", LATER);
        second.advance(id);
        var waiting = service.get(id);
        assertThat(waiting.summary().phase()).isEqualTo(Phase.RESTORING);
        assertThat(waiting.workloadSession().restorationState()).isEqualTo(RestorationState.PENDING);
        assertThat(waiting.workloadSession().conflictReason()).contains("unreachable");
        assertThat(workloads.getLease(target()).status()).isEqualTo(LeaseStatus.RECOVERY_LOCKED);
        assertThatThrownBy(() -> start(policy(4), 3600)).hasMessageContaining("unresolved restoration");
        assertThatThrownBy(this::reserveOutside).hasMessageContaining("changing this service");
        // The permission can be missing too, for example when the token ended.
        port.failInspect = false;
        access.refusal = new ConnectionProblem(403, "CHANGE_ACCESS_REQUIRED", "no permission");
        second.advance(id);
        assertThat(service.get(id).workloadSession().conflictReason()).isEqualTo("no permission");
        access.refusal = null;
        second.advance(id);
        assertRestored(service.get(id), new ControlledFields(2, 750, 750));
        assertThatCode(this::reserveOutside).doesNotThrowAnyException();
    }

    @Test
    void someoneElsesEditStopsTheSearchAndIsNeverOverwritten() throws Exception {
        var id = start(policy(4), 3600);
        until(id, Phase.MEASURING, 2);
        runner.advance(id); // The test is running now.
        port.fields = new ControlledFields(5, 1000, 1000);
        port.readyReplicas = 5;
        var done = finish(id);
        assertThat(done.summary().status()).isEqualTo("FAILED");
        assertThat(done.summary().stopReason()).contains("Someone else changed");
        assertThat(done.candidates()).hasSize(1);
        assertThat(done.summary().restorationState()).isEqualTo(RestorationState.DRIFT_DETECTED);
        assertThat(port.fields).isEqualTo(new ControlledFields(5, 1000, 1000));
        assertThat(workloads.getLease(target()).status()).isEqualTo(LeaseStatus.RECOVERY_LOCKED);
        // The person puts the settings back and asks again.
        port.fields = new ControlledFields(2, 750, 750);
        port.readyReplicas = 2;
        mvc.perform(post("/api/experiments/optimizations/" + id + "/restore").with(csrf())).andExpect(status().isOk())
                .andExpect(jsonPath("$.summary.phase").value("RESTORING")).andExpect(jsonPath("$.progress.owner").doesNotExist());
        assertRestored(finish(id), new ControlledFields(2, 750, 750));
        mvc.perform(post("/api/experiments/optimizations/" + id + "/restore").with(csrf())).andExpect(status().isConflict());
    }

    @Test
    void aMemoryChangeAlsoEndsTheComparisonButStillRestores() {
        var id = start(policy(4), 3600);
        until(id, Phase.MEASURING, 1);
        port.memoryLimit = "512Mi";
        var done = finish(id);
        assertThat(done.summary().stopReason()).contains("Someone else changed");
        assertRestored(done, new ControlledFields(2, 750, 750));
        assertThat(port.memoryLimit).isEqualTo("512Mi");
    }

    @Test
    void stopEndsTheRunningTestAndRestores() {
        var id = start(policy(4), 3600);
        until(id, Phase.MEASURING, 2);
        tests.running = true;
        runner.advance(id);
        runner.advance(id);
        assertThatThrownBy(this::reserveOutside).hasMessageContaining("changing this service");
        var stopped = service.stop(id, "admin");
        assertThat(stopped.summary().status()).isEqualTo("CANCELLED");
        assertThat(stopped.summary().restorationState()).isNotEqualTo(RestorationState.RESTORED);
        var done = finish(id);
        assertThat(tests.stopped).isNotEmpty();
        assertThat(runs.hasActiveOrUnresolvedRun(target())).isFalse();
        assertThat(done.candidates()).hasSize(1);
        assertThat(done.summary().conclusion()).isEqualTo(Conclusion.CANCELLED);
        assertThat(service.stop(id, "admin").summary().stopReason()).isEqualTo("Stopped by a person.");
        assertRestored(done, new ControlledFields(2, 750, 750));
    }

    @Test
    void slowRolloutsAreAwaitedAndFailedOnesAreNotSloFailures() {
        var id = start(policy(2), 3600);
        port.simulateRolloutFailure = true;
        runner.advance(id);
        runner.advance(id);
        assertThat(service.get(id).summary().phase()).isEqualTo(Phase.CHANGING);
        assertThat(tests.measured).isEmpty();
        runner(service.owner(), IMPATIENT).advance(id);
        var failed = service.get(id).candidates().getFirst();
        assertThat(failed.verdict()).isEqualTo(CandidateVerdict.ROLLOUT_FAILED);
        assertThat(failed.rolloutSucceeded()).isFalse();
        port.simulateRolloutFailure = false;
        var done = finish(id);
        assertThat(done.candidates()).hasSize(2);
        assertThat(done.candidates().getLast().verdict()).isEqualTo(CandidateVerdict.PASS);
        assertRestored(done, new ControlledFields(2, 750, 750));
    }

    @Test
    void theOriginalSettingsCountAsRestoredOnlyWhenTheirPodsAreReady() {
        var id = start(policy(4), 3600);
        until(id, Phase.MEASURING, 1);
        until(id, Phase.MEASURING, 2);
        service.stop(id, "admin");
        port.simulateRolloutFailure = true;
        runner.advance(id);
        assertThat(port.fields).isEqualTo(new ControlledFields(2, 750, 750));
        assertThat(service.get(id).summary().restorationState()).isEqualTo(RestorationState.RUNNING);
        runner(service.owner(), IMPATIENT).advance(id);
        assertThat(service.get(id).summary().restorationState()).isEqualTo(RestorationState.FAILED);
        assertThat(service.get(id).summary().phase()).isEqualTo(Phase.RESTORING);
        int sent = port.patches;
        port.readyReplicas = 2;
        assertRestored(finish(id), new ControlledFields(2, 750, 750));
        assertThat(port.patches).isEqualTo(sent);
    }

    @Test
    void theTimeLimitEndsTheSearchAndRestores() {
        var id = start(policy(6), 3600);
        until(id, Phase.MEASURING, 2);
        tests.running = true;
        runner.advance(id);
        db.update("UPDATE optimization_session SET created_at = created_at - INTERVAL '1 hour' WHERE id = ?", id);
        var done = finish(id);
        assertThat(done.summary().conclusion()).isEqualTo(Conclusion.BUDGET_EXHAUSTED);
        assertThat(done.summary().recommendedCpuMillicores()).isEqualTo(750); // The best finished setup is kept.
        assertThat(runs.hasActiveOrUnresolvedRun(target())).isFalse();
        assertRestored(done, new ControlledFields(2, 750, 750));
    }

    @Test
    void waitingIsHarmlessBeforeAChangeAndLimitedAfterIt() {
        tests.notReady = "Runtime check is running.";
        var id = start(policy(4), 3600);
        var impatient = runner(service.owner(), IMPATIENT);
        impatient.advance(id);
        impatient.advance(id);
        assertThat(service.get(id).summary().phase()).isEqualTo(Phase.PREPARING);
        assertThat(service.get(id).progress().waitingReason()).isEqualTo("Runtime check is running.");
        assertThat(port.patches).isZero();
        tests.notReady = null;
        until(id, Phase.MEASURING, 1);
        assertThat(service.get(id).progress().waitingReason()).isNull();
        tests.notReady = "Runtime check is running.";
        impatient.advance(id);
        assertThat(service.get(id).summary().stopReason()).contains("waiting too long");
        assertRestored(finish(id), new ControlledFields(2, 750, 750));
    }

    @Test
    void invalidTestsNeverQualifyASetup() {
        tests.rule = (fields, test) -> SloVerdict.Outcome.INSUFFICIENT_DATA;
        var done = finish(start(policy(2), 3600));
        assertThat(done.trials()).hasSize(4);
        assertThat(done.candidates()).allMatch(c -> c.verdict() == CandidateVerdict.INSUFFICIENT_DATA);
        assertThat(done.rankedFeasible()).isEmpty();
        assertThat(done.summary().conclusion()).isEqualTo(Conclusion.NO_FEASIBLE_CANDIDATE);
        assertRestored(done, new ControlledFields(2, 750, 750));
    }

    @Test
    void aSearchThatCouldNotFinishOrCompareIsRefusedBeforeAnyChange() {
        assertThatThrownBy(() -> start(policy(1), 3600)).hasMessageContaining("at least two setups");
        assertThatThrownBy(() -> start(policy(4), 60)).hasMessageContaining("Allow at least");
        access.expires = Instant.now().plusSeconds(3700);
        assertThatThrownBy(() -> start(policy(4), 3600)).hasMessageContaining("change token ends before");
        access.expires = Instant.now().plusSeconds(6000);
        reserveOutside();
        assertThatThrownBy(() -> start(policy(4), 3600)).hasMessageContaining("is using this service");
        assertThat(workloads.getLease(target())).isNull();
        db.queryForList("SELECT id FROM experiment_run WHERE target_id = ?", UUID.class, target()).forEach(run -> runs.stop(run, "admin"));
        var id = start(policy(4), 3600);
        assertThatThrownBy(() -> start(policy(4), 3600)).hasMessageContaining("owned by another");
        assertRestored(restart(id), new ControlledFields(2, 750, 750));
    }

    @Test
    void aFullGridTestsEverySetupThroughTheSamePathAndIsExported() throws Exception {
        var bounds = new Policy(250, 1000, 250, 1, 3, 1, 50, CpuPolicy.COUPLED_REQUEST_AND_LIMIT, SidecarAccounting.TARGET_CONTAINER_ONLY, 0,
                Objective.MIN_TOTAL_ALLOCATED_CPU_MILLICORES, TieBreakOrder.FEWER_REPLICAS_THEN_LOWER_P95_THEN_STABLE_ID, 2, 1);
        assertThatThrownBy(() -> start(policy(4), 36000, Method.FULL_GRID)).hasMessageContaining("16 setups");
        assertThatThrownBy(() -> start(bounds, 600, Method.FULL_GRID)).hasMessageContaining("12 setups");
        var grid = finish(start(bounds, 36000, Method.FULL_GRID));
        assertThat(grid.summary().status()).isEqualTo("COMPLETED");
        assertThat(grid.summary().algorithmVersion()).isEqualTo("optimizer-grid-v1");
        assertThat(grid.candidates()).hasSize(12).extracting(CandidateObservation::spec).doesNotHaveDuplicates();
        assertThat(grid.candidates().getFirst().spec()).isEqualTo(new CandidateSpec(1, 250));
        assertThat(grid.trials()).hasSize(24);
        assertThat(grid.summary().bestAllocatedCpuMillicores()).isEqualTo(1000);
        assertRestored(grid, new ControlledFields(2, 750, 750));

        // The search, on the same snapshot, agrees with the grid. Both are rows of one export, also when a search was stopped.
        var search = finish(start(policy(6), 3600));
        assertThat(search.summary().bestAllocatedCpuMillicores()).isEqualTo(grid.summary().bestAllocatedCpuMillicores());
        var stopped = start(policy(6), 3600);
        service.stop(stopped, "admin");
        finish(stopped);
        var body = json.readTree(mvc.perform(get("/api/reports/evaluation?targetId=" + target())).andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
        assertThat(body.path("sessions")).isEmpty();
        assertThat(body.path("optimizations")).hasSize(3);
        assertThat(body.at("/optimizations/0/method").asText()).isEqualTo("FULL_GRID");
        assertThat(body.at("/optimizations/0/setups").asInt()).isEqualTo(12);
        assertThat(body.at("/optimizations/0/original_cpu_limit_m").asInt()).isEqualTo(750);
        assertThat(body.at("/optimizations/2/status").asText()).isEqualTo("CANCELLED");
        assertThat(body.at("/optimizations/2/restoration_state").asText()).isEqualTo("RESTORED");
        assertThat(body.at("/optimizations/0/snapshot_sha256").asText()).isEqualTo(body.at("/optimizations/1/snapshot_sha256").asText());
        assertThat(body.path("setups")).hasSize(12 + search.candidates().size());
        assertThat(body.path("setupTests")).hasSize(24 + search.trials().size());
        assertThat(body.toString()).doesNotContain("http://", "import http", "\"admin\"");
        for (String table : List.of("OPTIMIZATIONS", "SETUPS", "SETUP_TESTS"))
            assertThat(mvc.perform(get("/api/reports/evaluation?table=" + table + "&targetId=" + target())).andExpect(status().isOk())
                    .andReturn().getResponse().getContentAsString()).startsWith("session_id,method,");
    }

    @Test
    void withoutPermissionNothingStarts() throws Exception {
        mvc.perform(get("/api/experiments/optimizations/readiness?snapshotId=" + snapshot.id()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.ready").value(false)).andExpect(jsonPath("$.mutationGrantConfigured").value(false));
        var request = new OptimizationService.StartRequest(snapshot.id(), policy(4), "uid-1", "app", true, 3600, null);
        mvc.perform(post("/api/experiments/optimizations").with(csrf()).contentType("application/json").content(json.writeValueAsString(request)))
                .andExpect(status().isForbidden());
        var unlimited = new OptimizationService.StartRequest(snapshot.id(), policy(4), "uid-1", "app", true, null, null);
        mvc.perform(post("/api/experiments/optimizations").with(csrf()).contentType("application/json").content(json.writeValueAsString(unlimited)))
                .andExpect(status().isBadRequest());
    }

    private static final class Crash extends Error {}

    private UUID target() { return snapshot.inputs().target().id(); }

    private OptimizationRunner runner(String owner, OptimizationRunner.Timing timing) {
        return new OptimizationRunner(service, workloads, access, tests, owner, timing);
    }

    private UUID start(Policy policy, int seconds) { return start(policy, seconds, null); }

    private UUID start(Policy policy, int seconds, Method method) {
        return service.start(new OptimizationService.StartRequest(snapshot.id(), policy, port.uid, "app", true, seconds, method), "admin").summary().id();
    }

    private OptimizationService.SessionView finish(UUID id) {
        for (int i = 0; i < 200 && service.get(id).summary().phase() != Phase.FINISHED; i++) runner.advance(id);
        return service.get(id);
    }

    private OptimizationService.SessionView restart(UUID id) {
        runner = runner("process " + UUID.randomUUID(), LATER);
        var done = finish(id);
        runner = runner(service.owner(), PATIENT);
        return done;
    }

    /** Advances until the given setup reaches the phase. */
    private void until(UUID id, Phase phase, int setup) {
        for (int i = 0; i < 100; i++) {
            var view = service.get(id);
            if (view.summary().phase() == phase && view.candidates().size() == setup - 1) return;
            runner.advance(id);
        }
        throw new AssertionError("Never reached " + phase + ": " + service.get(id).summary());
    }

    private void reserveOutside() {
        var single = snapshots.deriveSingleRunTrial(snapshot.id(), 20, "outside", "admin");
        runs.reserve(new RunIntents.Start(single.id(), UUID.randomUUID(), single.sha256(), true), "admin");
    }

    private void assertRestored(OptimizationService.SessionView done, ControlledFields original) {
        assertThat(done.summary().phase()).isEqualTo(Phase.FINISHED);
        assertThat(done.summary().restorationState()).isEqualTo(RestorationState.RESTORED);
        assertThat(port.fields).isEqualTo(original);
        assertThat(workloads.getLease(target()).status()).isEqualTo(LeaseStatus.RELEASED);
    }

    private static Policy policy(int setups) {
        return new Policy(250, 1000, 250, 1, 4, 1, 50, CpuPolicy.COUPLED_REQUEST_AND_LIMIT, SidecarAccounting.TARGET_CONTAINER_ONLY, 0,
                Objective.MIN_TOTAL_ALLOCATED_CPU_MILLICORES, TieBreakOrder.FEWER_REPLICAS_THEN_LOWER_P95_THEN_STABLE_ID, setups, 3);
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
