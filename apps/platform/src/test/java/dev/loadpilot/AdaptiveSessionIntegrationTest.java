package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.experiments.*;
import dev.loadpilot.loadtesting.*;
import dev.loadpilot.measurements.SloVerdict;
import dev.loadpilot.scenarios.ScenarioApi;
import dev.loadpilot.scenarios.ScenarioStore;
import dev.loadpilot.targets.*;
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
class AdaptiveSessionIntegrationTest {
    @Autowired MockMvc mvc;
    @Autowired JdbcTemplate db;
    @Autowired TargetStore targets;
    @Autowired ScenarioStore scenarios;
    @Autowired ExperimentDrafts.Store drafts;
    @Autowired ExperimentSnapshots.Store snapshots;
    @Autowired RunIntents runs;
    @Autowired AdaptiveSessionStore adaptive;
    @Autowired AdaptiveOrchestrator orchestrator;
    @Autowired ObjectMapper json;

    @Test
    void persistsBoundedAdaptiveSessionReplaysDecisionsAndSupportsIdempotentStop() throws Exception {
        var snap = createAdaptiveSnapshot();

        var createdResp = mvc.perform(post("/api/experiments/adaptive").with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(new AdaptiveSessionStore.CreateRequest(snap.id()))))
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.summary.status").value("ACTIVE"))
                .andExpect(jsonPath("$.summary.nextProposedRate").value(10))
                .andExpect(jsonPath("$.replayVerified").value(true))
                .andReturn();
        UUID sessionId = UUID.fromString(json.readTree(createdResp.getResponse().getContentAsString()).path("summary").path("id").asText());

        // Record trial at 10 (PASS) -> proposes 20
        var after10 = adaptive.recordTrial(sessionId, new AdaptiveSessionStore.RecordTrialRequest(
                null, 10, 9.9, SloVerdict.Outcome.PASS, UUID.randomUUID(), 45, false, "passed"), "admin");
        assertThat(after10.summary().nextProposedRate()).isEqualTo(20);
        assertThat(after10.summary().highestValidPassRate()).isEqualTo(10);
        assertThat(after10.replayVerified()).isTrue();

        // Wrong rate rejected
        assertThatThrownBy(() -> adaptive.recordTrial(sessionId, new AdaptiveSessionStore.RecordTrialRequest(
                null, 50, 50.0, SloVerdict.Outcome.PASS, UUID.randomUUID(), 45, false, null), "admin"))
                .isInstanceOf(ExperimentDrafts.Problem.class);

        // Record trial at 20 (FAIL) -> bracket [10, 20), precision 5 -> proposes midpoint 15
        var after20 = adaptive.recordTrial(sessionId, new AdaptiveSessionStore.RecordTrialRequest(
                null, 20, 19.8, SloVerdict.Outcome.FAIL, UUID.randomUUID(), 45, false, "latency breach"), "admin");
        assertThat(after20.summary().nextProposedRate()).isEqualTo(15);

        // Record trial at 15 (PASS) -> bracket [15, 20) width 5 <= precision 5 -> BRACKETED_INTERVAL
        var done = adaptive.recordTrial(sessionId, new AdaptiveSessionStore.RecordTrialRequest(
                null, 15, 14.9, SloVerdict.Outcome.PASS, UUID.randomUUID(), 45, false, "passed"), "admin");
        assertThat(done.summary().status()).isEqualTo("COMPLETED");
        assertThat(done.summary().conclusion()).isEqualTo(AdaptiveModels.Conclusion.BRACKETED_INTERVAL);
        assertThat(done.summary().highestValidPassRate()).isEqualTo(15);
        assertThat(done.summary().lowestValidFailRate()).isEqualTo(20);
        assertThat(done.replayVerified()).isTrue();
        assertThat(done.decisions()).hasSize(4);

        // Second session stopped cleanly via REST API
        var second = adaptive.create(snap.id(), "admin");
        mvc.perform(post("/api/experiments/adaptive/" + second.summary().id() + "/stop").with(csrf()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.summary.status").value("CANCELLED"))
                .andExpect(jsonPath("$.summary.conclusion").value("CANCELLED"));
        // Idempotent second stop
        mvc.perform(post("/api/experiments/adaptive/" + second.summary().id() + "/stop").with(csrf()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.summary.status").value("CANCELLED"));
        // No further trial allowed after stop
        assertThatThrownBy(() -> adaptive.recordTrial(second.summary().id(), new AdaptiveSessionStore.RecordTrialRequest(
                null, 10, 10.0, SloVerdict.Outcome.PASS, UUID.randomUUID(), 30, false, null), "admin"))
                .isInstanceOf(ExperimentDrafts.Problem.class);
    }

    @Test
    @org.springframework.transaction.annotation.Transactional(propagation = org.springframework.transaction.annotation.Propagation.NOT_SUPPORTED)
    void lp01AdaptiveReadinessDerivesBoundedSingleRunTrialSnapshotAndHandlesWaitingAndIdempotentRecording() throws Exception {
        var adaptiveSnap = createAdaptiveSnapshot();

        // Adaptive readiness endpoint accepts ADAPTIVE_LOAD snapshots (reporting initial rate & bounds)
        mvc.perform(get("/api/experiments/adaptive/readiness?snapshotId=" + adaptiveSnap.id()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.initialProposedRate").value(10))
                .andExpect(jsonPath("$.minimumRate").value(10))
                .andExpect(jsonPath("$.maximumRate").value(50))
                .andExpect(jsonPath("$.precision").value(5));

        // Derived single-run trial snapshot is valid SINGLE_RUN and rejected by adaptive readiness with MODE_MISMATCH
        var derived = snapshots.deriveSingleRunTrial(adaptiveSnap.id(), 10, "Trial 1 (10 iter/s)", "admin");
        assertThat(derived.inputs().mode()).isEqualTo("SINGLE_RUN");
        assertThat(derived.inputs().measurementRate()).isEqualTo(10);
        assertThat(derived.inputs().target()).isEqualTo(adaptiveSnap.inputs().target());

        mvc.perform(get("/api/experiments/adaptive/readiness?snapshotId=" + derived.id()))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("MODE_MISMATCH"))
                .andExpect(jsonPath("$.message").value("Adaptive readiness requires a finalized ADAPTIVE_LOAD snapshot."));
        mvc.perform(get("/api/experiments/adaptive/" + java.util.UUID.randomUUID()))
                .andExpect(status().isNotFound()).andExpect(jsonPath("$.code").value("ADAPTIVE_ERROR"));
        mvc.perform(get("/api/experiments/adaptive/not-an-id"))
                .andExpect(status().isBadRequest()).andExpect(jsonPath("$.code").value("ADAPTIVE_INVALID"));

        // Advancing an active session without runtime admission configured records a clear waiting diagnostic without failing the session
        var session = adaptive.create(adaptiveSnap.id(), "admin");
        var advanced = orchestrator.advanceSession(session.summary().id());
        assertThat(advanced.summary().status()).isEqualTo("ACTIVE");
        assertThat(advanced.summary().waitingReason()).isNotBlank();
        assertThat(advanced.summary().activeTrialSnapshotId()).isNotNull();

        // Idempotent completeActiveTrial ignores duplicate recording of the same real persisted runId
        var reservedRun = runs.reserve(new RunIntents.Start(derived.id(), UUID.randomUUID(), derived.sha256(), true), "admin");
        runs.stop(reservedRun.id(), "admin");
        var rec1 = adaptive.completeActiveTrial(session.summary().id(),
                new AdaptiveSessionStore.RecordTrialRequest(reservedRun.id(), 10, 10.0, SloVerdict.Outcome.PASS, UUID.randomUUID(), 25, false, "ok"), "admin");
        var rec2 = adaptive.completeActiveTrial(session.summary().id(),
                new AdaptiveSessionStore.RecordTrialRequest(reservedRun.id(), 10, 10.0, SloVerdict.Outcome.PASS, UUID.randomUUID(), 25, false, "ok"), "admin");
        assertThat(rec1.summary().usedTrials()).isEqualTo(1);
        assertThat(rec2.summary().usedTrials()).isEqualTo(1);
        assertThat(rec2.trialRunIds().get(1)).isEqualTo(reservedRun.id());
        assertThat(db.queryForObject("SELECT t.started_at = r.created_at FROM adaptive_load_trial t JOIN experiment_run r ON r.id = t.run_id WHERE t.run_id = ?",
                Boolean.class, reservedRun.id())).isTrue();
    }

    @Test
    void sessionKeepsTheRulesItWasStartedOn() {
        var snap = createAdaptiveSnapshot(2);
        // New session: a tie is broken by a third trial, also when every step reloads the session from the database.
        var current = adaptive.create(snap.id(), "admin");
        assertThat(current.summary().algorithmVersion()).isEqualTo("adaptive-bracket-v2");
        var tie = record(current.summary().id(), 10, SloVerdict.Outcome.PASS, SloVerdict.Outcome.FAIL);
        assertThat(tie.summary().status()).isEqualTo("ACTIVE");
        assertThat(tie.summary().nextProposedRate()).isEqualTo(10);
        var decided = record(current.summary().id(), 10, SloVerdict.Outcome.PASS);
        assertThat(decided.summary().nextProposedRate()).isEqualTo(20);
        assertThat(decided.replayVerified()).isTrue();

        // A session an earlier release left active finishes on its own rules.
        var old = adaptive.create(snap.id(), "admin");
        db.update("UPDATE adaptive_load_session SET algorithm_version='adaptive-bracket-v1' WHERE id=?", old.summary().id());
        var stopped = record(old.summary().id(), 10, SloVerdict.Outcome.PASS, SloVerdict.Outcome.FAIL);
        assertThat(stopped.summary().conclusion()).isEqualTo(AdaptiveModels.Conclusion.INCONCLUSIVE_CONTRADICTORY);
        assertThat(stopped.summary().algorithmVersion()).isEqualTo("adaptive-bracket-v1");
        assertThat(stopped.decisions().getLast().algorithmVersion()).isEqualTo("adaptive-bracket-v1");
        assertThat(stopped.replayVerified()).isTrue();
    }

    @Test
    void sweepsUseTheSameSessionsAndSaveMethodVersionAndClockTimes() throws Exception {
        var snap = createAdaptiveSnapshot(2);
        for (var method : AdaptiveModels.Method.values()) {
            var created = mvc.perform(post("/api/experiments/adaptive").with(csrf()).contentType("application/json")
                            .content("{\"snapshotId\":\"" + snap.id() + "\",\"method\":\"" + method + "\"}"))
                    .andExpect(status().isCreated())
                    .andExpect(jsonPath("$.summary.method").value(method.name()))
                    .andExpect(jsonPath("$.summary.algorithmVersion").value(method.version()))
                    .andExpect(jsonPath("$.summary.finishedAt").doesNotExist()).andReturn();
            var view = adaptive.get(UUID.fromString(json.readTree(created.getResponse().getContentAsString()).at("/summary/id").asText()));
            var loads = new ArrayList<Integer>();
            // Range 10-50, step 5, true capacity 17; the budget of 10 trials ends the full sweep early.
            while ("ACTIVE".equals(view.summary().status())) {
                int rate = view.summary().nextProposedRate();
                loads.add(rate);
                view = record(view.summary().id(), rate, rate <= 17 ? SloVerdict.Outcome.PASS : SloVerdict.Outcome.FAIL);
            }
            assertThat(loads).isEqualTo(switch (method) {
                case ADAPTIVE -> List.of(10, 10, 20, 20, 15, 15);
                case STOPPING_SWEEP -> List.of(10, 10, 15, 15, 20, 20);
                case FULL_SWEEP -> List.of(10, 10, 15, 15, 20, 20, 25, 25, 30, 30);
            });
            assertThat(view.summary().finishedAt()).isNotNull();
            assertThat(view.summary().highestValidPassRate()).isEqualTo(15);
            assertThat(view.summary().lowestValidFailRate()).isEqualTo(20);
            assertThat(view.replayVerified()).isTrue();
        }
        mvc.perform(post("/api/experiments/adaptive").with(csrf()).contentType("application/json")
                .content("{\"snapshotId\":\"" + snap.id() + "\",\"method\":\"GUESS\"}")).andExpect(status().isBadRequest());
    }

    @Test
    void evaluationExportHasOneRowPerSessionAndTrialIncludingInconclusiveOnes() throws Exception {
        var snap = createAdaptiveSnapshot(2);
        UUID target = snap.inputs().target().id();
        var answered = adaptive.create(snap.id(), AdaptiveModels.Method.STOPPING_SWEEP, "admin").summary().id();
        record(answered, 10, SloVerdict.Outcome.PASS, SloVerdict.Outcome.FAIL, SloVerdict.Outcome.PASS);
        record(answered, 15, SloVerdict.Outcome.FAIL, SloVerdict.Outcome.FAIL);
        var inconclusive = adaptive.create(snap.id(), "admin").summary().id();
        record(inconclusive, 10, SloVerdict.Outcome.INSUFFICIENT_DATA, SloVerdict.Outcome.INSUFFICIENT_DATA);
        var stopped = adaptive.create(snap.id(), AdaptiveModels.Method.FULL_SWEEP, "admin").summary().id();
        adaptive.stop(stopped, "admin");
        var active = adaptive.create(snap.id(), "admin").summary().id();
        db.update("UPDATE adaptive_load_trial SET note='=HYPERLINK(1), \"x\"', started_at=recorded_at - interval '90 seconds' WHERE session_id=? AND trial_index=1", answered);

        var body = json.readTree(mvc.perform(get("/api/reports/evaluation?targetId=" + target)).andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString());
        assertThat(body.path("format").asText()).isEqualTo("loadpilot-evaluation-v1");
        assertThat(body.path("sessions")).hasSize(4);
        assertThat(body.path("trials")).hasSize(7);
        for (UUID id : List.of(answered, inconclusive, stopped, active)) {
            var saved = adaptive.get(id);
            var row = java.util.stream.StreamSupport.stream(body.path("sessions").spliterator(), false)
                    .filter(r -> r.path("session_id").asText().equals(id.toString())).findFirst().orElseThrow();
            assertThat(row.path("method").asText()).isEqualTo(saved.summary().method().name());
            assertThat(row.path("algorithm_version").asText()).isEqualTo(saved.summary().algorithmVersion());
            assertThat(row.path("status").asText()).isEqualTo(saved.summary().status());
            assertThat(row.path("conclusion").asText()).isEqualTo(saved.summary().conclusion().name());
            assertThat(row.path("trials").asInt()).isEqualTo(saved.trials().size());
            assertThat(row.path("finished_at").isNull()).isEqualTo(id.equals(active));
            assertThat(row.path("clock_seconds").isNull()).isEqualTo(id.equals(active));
            assertThat(row.path("snapshot_sha256").asText()).isEqualTo(snap.sha256());
            assertThat(row.path("mixed_levels").asInt()).isEqualTo(id.equals(answered) ? 1 : 0);
            assertThat(row.path("insufficient_trials").asInt()).isEqualTo(id.equals(inconclusive) ? 2 : 0);
        }
        // Sessions made in one transaction share a creation time, so find the rows by session instead of by position.
        var own = java.util.stream.StreamSupport.stream(body.path("trials").spliterator(), false)
                .filter(r -> r.path("session_id").asText().equals(answered.toString())).toList();
        assertThat(own.get(0).path("clock_seconds").asDouble()).isEqualTo(90.0);
        assertThat(own.get(0).path("outcome").asText()).isEqualTo("PASS");
        assertThat(own.get(1).path("clock_seconds").isNull()).isTrue();
        assertThat(body.toString()).doesNotContain("http://", "import http", "\"admin\"");

        String trials = mvc.perform(get("/api/reports/evaluation?table=TRIALS&targetId=" + target)).andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith("text/csv")).andReturn().getResponse().getContentAsString();
        assertThat(trials.lines()).hasSize(8).first().asString().startsWith("session_id,method,trial_index,run_id,requested_rate");
        assertThat(trials).doesNotContain(",=HYPERLINK").contains("HYPERLINK");
        String none = mvc.perform(get("/api/reports/evaluation?table=SESSIONS&targetId=" + UUID.randomUUID())).andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        assertThat(none.lines()).hasSize(1);
        mvc.perform(get("/api/reports/evaluation?table=users")).andExpect(status().isBadRequest());
    }

    private AdaptiveSessionStore.SessionView record(UUID session, int rate, SloVerdict.Outcome... outcomes) {
        for (var outcome : outcomes) adaptive.recordTrial(session, new AdaptiveSessionStore.RecordTrialRequest(
                null, rate, (double) rate, outcome, UUID.randomUUID(), 30, false, null), "admin");
        return adaptive.get(session);
    }

    private ExperimentSnapshots.Snapshot createAdaptiveSnapshot() { return createAdaptiveSnapshot(1); }

    private ExperimentSnapshots.Snapshot createAdaptiveSnapshot(int repetitions) {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        var target = targets.create(new TargetInput(
                "AdaptSvc " + suffix, "http://adapt-" + suffix + ".local:8080", "STAGING",
                "ns-" + suffix, "adapt-" + suffix, "app", "cred-ref", "prom-ref", null), "admin");
        var scenario = scenarios.save(null, new ScenarioApi.Input(
                "AdaptScript " + suffix, "import http from 'k6/http'; export default function() { http.get('http://adapt.local/health', { timeout: '2s', redirects: 0 }); }", null), "admin");
        UUID valId = UUID.randomUUID();
        db.update("INSERT INTO scenario_validation(id, scenario_id, version, sha256, syntax_valid, policy_accepted, policy_version, parser_version, findings, created_by) VALUES (?,?,?,?, true, true, 'static-review-v1', '8.19.0', '[]'::jsonb, 'admin')",
                valId, scenario.scenarioId(), scenario.version(), scenario.sha256());
        db.update("INSERT INTO scenario_approval(id, scenario_id, version, sha256, validation_id, policy_version, parser_version, approved_by) VALUES (?,?,?,?,?, 'static-review-v1', '8.19.0', 'admin')",
                UUID.randomUUID(), scenario.scenarioId(), scenario.version(), scenario.sha256(), valId);

        var settings = new ExperimentSettingsApi.Settings(10, 50, 30, 5, 250, 0.02, repetitions, 10, 600);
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
