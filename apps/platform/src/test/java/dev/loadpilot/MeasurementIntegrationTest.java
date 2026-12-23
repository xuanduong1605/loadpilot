package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.experiments.*;
import dev.loadpilot.measurements.*;
import dev.loadpilot.scenarios.*;
import dev.loadpilot.targets.*;
import java.time.Instant;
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
import static org.hamcrest.Matchers.containsString;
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
class MeasurementIntegrationTest {
    @Autowired MockMvc mvc;
    @Autowired JdbcTemplate db;
    @Autowired TargetStore targets;
    @Autowired ScenarioStore scenarios;
    @Autowired ExperimentDrafts.Store drafts;
    @Autowired ExperimentSnapshots.Store snapshots;
    @Autowired RunIntents runs;
    @Autowired RunResults results;
    @Autowired MeasurementService measurements;
    @Autowired ObjectMapper json;

    @Test
    void persistsImmutableVerdictUpdatesRunResultAndBuildsGrafanaLink() throws Exception {
        var run = createTerminalRun("https://grafana.lab.local/d/loadpilot-service");
        Instant start = Instant.parse("2026-12-10T12:00:10Z");
        Instant end = Instant.parse("2026-12-10T12:00:40Z");
        var evidence = new MeasurementEvidence(
                run.id(), run.attemptId(), run.shardId(), run.snapshotId(),
                "prometheus+k6", "MEASUREMENT_WINDOW_EXCLUDING_WARMUP",
                start, end, end.plusSeconds(4), true, 30.0, 1.0, 4L,
                20.0, "iterations/s", 19.8, 600L, 2L, 600L, 0L, false, 0.25, 0.30,
                95.0, 140.0, 190.0, 220.0, 128.0, "prometheus", true, true);

        // Before evaluation, verdict is UNEVALUATED
        assertThat(results.read(run.id()).verdict()).isEqualTo("UNEVALUATED");

        var saved = measurements.evaluateAndPersist(run.id(), evidence, ValidityPolicy.defaults(), "admin");
        assertThat(saved.outcome()).isEqualTo(SloVerdict.Outcome.PASS);
        assertThat(saved.sha256()).matches("[0-9a-f]{64}");

        // Idempotent replay with exact same evidence succeeds
        var replayed = measurements.evaluateAndPersist(run.id(), evidence, ValidityPolicy.defaults(), "admin");
        assertThat(replayed.id()).isEqualTo(saved.id());

        // Conflicting evidence on the same run is rejected with 409
        var altered = new MeasurementEvidence(
                run.id(), run.attemptId(), run.shardId(), run.snapshotId(),
                "prometheus+k6", "MEASUREMENT_WINDOW_EXCLUDING_WARMUP",
                start, end, end.plusSeconds(4), true, 30.0, 1.0, 4L,
                20.0, "iterations/s", 19.8, 600L, 200L, 600L, 0L, false, 0.25, 0.30,
                95.0, 900.0, 1200.0, 220.0, 128.0, "prometheus", true, true);
        assertThatThrownBy(() -> measurements.evaluateAndPersist(run.id(), altered, ValidityPolicy.defaults(), "admin"))
                .isInstanceOf(ExperimentDrafts.Problem.class);

        // RunResults, RunIntents, and REST API agree on PASS verdict + Grafana contextual link
        assertThat(results.read(run.id()).verdict()).isEqualTo("PASS");
        assertThat(runs.get(run.id()).verdict()).isEqualTo("PASS");
        mvc.perform(get("/api/experiments/runs/" + run.id() + "/verdict"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.outcome").value("PASS"))
                .andExpect(jsonPath("$.executionStatus").value("COMPLETED"))
                .andExpect(jsonPath("$.evaluation.validity.valid").value(true))
                .andExpect(jsonPath("$.grafanaUrl").value(containsString("https://grafana.lab.local/d/loadpilot-service?var-namespace=")));

        // Tampering with stored JSON fails integrity check (503)
        db.update("UPDATE experiment_measurement_verdict SET verdict_json = verdict_json || ' ' WHERE run_id = ?", run.id());
        assertThatThrownBy(() -> measurements.find(run.id()))
                .isInstanceOf(ExperimentDrafts.Problem.class)
                .hasMessageContaining("integrity");
    }

    @Test
    void verdictSavedByAnEarlierRuleVersionIsReturnedUnchanged() {
        var run = createTerminalRun("prometheus-ref-only");
        Instant start = Instant.parse("2026-12-10T12:00:00Z"), end = start.plusSeconds(30);
        var evidence = new MeasurementEvidence(
                run.id(), run.attemptId(), run.shardId(), run.snapshotId(), "k6", "MEASUREMENT_WINDOW_EXCLUDING_WARMUP",
                start, end, end.plusSeconds(4), true, 30.0, 1.0, 4L, 20.0, "iterations/s", 10.0, 300L, 0L, 300L, 300L,
                false, 0.2, 0.2, 400.0, 800.0, 1200.0, null, null, null, false, false);
        var current = measurements.evaluateAndPersist(run.id(), evidence, ValidityPolicy.defaults(), "admin");
        assertThat(current.outcome()).isEqualTo(SloVerdict.Outcome.FAIL);

        // The same evidence was Insufficient data under slo-eval-v1. Store that row as an old release would have.
        var row = db.queryForMap("SELECT evidence_json, verdict_json FROM experiment_measurement_verdict WHERE run_id = ?", run.id());
        String oldVerdict = ((String) row.get("verdict_json")).replace("slo-eval-v2", "slo-eval-v1").replaceFirst("\"outcome\":\"FAIL\"", "\"outcome\":\"INSUFFICIENT_DATA\"");
        String hash = dev.loadpilot.integrations.k6.K6PlanEnvelope.hash(run.id() + "|" + run.attemptId() + "|" + run.snapshotId()
                + "|slo-eval-v1|INSUFFICIENT_DATA|" + row.get("evidence_json") + "|" + oldVerdict);
        db.update("UPDATE experiment_measurement_verdict SET algorithm_version='slo-eval-v1', outcome='INSUFFICIENT_DATA', verdict_json=?, sha256=? WHERE run_id=?",
                oldVerdict, hash, run.id());

        var kept = measurements.evaluateAndPersist(run.id(), evidence, ValidityPolicy.defaults(), "admin");
        assertThat(kept.algorithmVersion()).isEqualTo("slo-eval-v1");
        assertThat(kept.outcome()).isEqualTo(SloVerdict.Outcome.INSUFFICIENT_DATA);
        assertThat(kept.sha256()).isEqualTo(hash);
    }

    @Test
    void invalidEvidencePersistsInsufficientDataEvenWhenLatencyBreachesThreshold() {
        var run = createTerminalRun("prometheus-ref-only");
        Instant start = Instant.parse("2026-12-10T12:00:00Z");
        Instant end = Instant.parse("2026-12-10T12:00:30Z");
        var staleBreach = new MeasurementEvidence(
                run.id(), run.attemptId(), run.shardId(), run.snapshotId(),
                "prometheus+k6", "WHOLE_RUN",
                start, end, end.plusSeconds(600), false, 30.0, 1.0, 600L,
                20.0, "iterations/s", 20.0, 600L, 120L, 600L, 0L, false, 0.2, 0.2,
                400.0, 800.0, 1200.0, null, null, null, false, false);

        var saved = measurements.evaluateAndPersist(run.id(), staleBreach, ValidityPolicy.defaults(), "admin");
        assertThat(saved.outcome()).isEqualTo(SloVerdict.Outcome.INSUFFICIENT_DATA);
        assertThat(measurements.read(run.id()).grafanaUrl()).isNull();
    }

    private RunIntents.Run createTerminalRun(String monitoringRef) {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        var target = targets.create(new TargetInput(
                "MeasSvc " + suffix, "http://svc-" + suffix + ".local:8080", "STAGING",
                "ns-" + suffix, "svc-" + suffix, "app", "cred-ref", monitoringRef, null), "admin");
        var scenario = scenarios.save(null, new ScenarioApi.Input(
                "Script " + suffix, "import http from 'k6/http'; export default function() { http.get('http://svc.local/health', { timeout: '2s', redirects: 0 }); }", null), "admin");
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
        var snap = snapshots.finalizeInputs(draft.id(), new ExperimentSnapshots.Finalize(draft.revision(), preview.sha256(), true), "admin");
        var run = runs.reserve(new RunIntents.Start(snap.id(), UUID.randomUUID(), snap.sha256(), true), "admin");
        db.update("UPDATE experiment_run SET status = 'COMPLETED', revision = revision + 1 WHERE id = ?", run.id());
        return runs.get(run.id());
    }
}
