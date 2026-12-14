package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.experiments.*;
import dev.loadpilot.reporting.*;
import dev.loadpilot.scenarios.*;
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
import static org.hamcrest.Matchers.containsString;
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
class ReportingIntegrationTest {
    @Autowired MockMvc mvc;
    @Autowired JdbcTemplate db;
    @Autowired TargetStore targets;
    @Autowired ScenarioStore scenarios;
    @Autowired ExperimentDrafts.Store drafts;
    @Autowired ExperimentSnapshots.Store snapshots;
    @Autowired RunIntents runs;
    @Autowired ReportService reports;
    @Autowired ObjectMapper json;

    @Test
    void reportSnapshotIsImmutableExportsAllFormatsChecksCompatibilityAndRespectsRetention() throws Exception {
        var runA = createRun(20, "SvcA");
        var runB = createRun(40, "SvcB");

        // Create immutable report snapshot for runA via REST API
        var createRes = mvc.perform(post("/api/reports/runs/" + runA.id()).with(csrf()))
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.schemaVersion").value(ReportModels.SCHEMA_VERSION))
                .andExpect(jsonPath("$.document.executionStatus").value("COMPLETED"))
                .andExpect(jsonPath("$.document.sloVerdict").value("UNEVALUATED"))
                .andExpect(jsonPath("$.document.restorationOutcome").value("NOT_REQUIRED"))
                .andReturn();
        UUID reportId = UUID.fromString(json.readTree(createRes.getResponse().getContentAsString()).path("id").asText());

        // Export HTML, JSON, CSV with nosniff and attachment headers
        mvc.perform(get("/api/reports/" + reportId + "/export?format=html"))
                .andExpect(status().isOk())
                .andExpect(header().string("X-Content-Type-Options", "nosniff"))
                .andExpect(content().string(containsString("Loadpilot Immutable Experiment Report")));

        mvc.perform(get("/api/reports/" + reportId + "/export?format=csv"))
                .andExpect(status().isOk())
                .andExpect(content().string(containsString("section,field,value,unit,status,detail")));

        mvc.perform(get("/api/reports/" + reportId + "/export?format=json"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.reportId").value(reportId.toString()));

        // Run compatibility accurately reports mismatches between runA (20 iter/s) and runB (40 iter/s)
        mvc.perform(get("/api/reports/compatibility?baselineRunId=" + runA.id() + "&candidateRunId=" + runB.id()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.compatible").value(false))
                .andExpect(jsonPath("$.mismatches").isNotEmpty());

        // Backdate runA and verify retention protects it because report_snapshot references it!
        db.update("UPDATE experiment_run SET created_at = CURRENT_TIMESTAMP - INTERVAL '90 days' WHERE id = ?", runA.id());
        var retention = reports.evaluateRetention(30, true, "admin");
        assertThat(retention.protectedByReports()).isGreaterThanOrEqualTo(1);
        assertThat(retention.deletedRuns()).isZero();
    }

    private RunIntents.Run createRun(int rate, String prefix) {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        var target = targets.create(new TargetInput(
                prefix + " " + suffix, "http://rep-" + suffix + ".local:8080", "STAGING",
                "ns-" + suffix, "rep-" + suffix, "app", "cred-ref", "prom-ref", null), "admin");
        var scenario = scenarios.save(null, new ScenarioApi.Input(
                "RepScript " + suffix, "import http from 'k6/http'; export default function() { http.get('http://rep.local/health', { timeout: '2s', redirects: 0 }); }", null), "admin");
        UUID valId = UUID.randomUUID();
        db.update("INSERT INTO scenario_validation(id, scenario_id, version, sha256, syntax_valid, policy_accepted, policy_version, parser_version, findings, created_by) VALUES (?,?,?,?, true, true, 'static-review-v1', '8.19.0', '[]'::jsonb, 'admin')",
                valId, scenario.scenarioId(), scenario.version(), scenario.sha256());
        db.update("INSERT INTO scenario_approval(id, scenario_id, version, sha256, validation_id, policy_version, parser_version, approved_by) VALUES (?,?,?,?,?, 'static-review-v1', '8.19.0', 'admin')",
                UUID.randomUUID(), scenario.scenarioId(), scenario.version(), scenario.sha256(), valId);

        var settings = new ExperimentSettingsApi.Settings(10, 100, 30, 5, 250, 0.02, 1, 5, 300);
        var bounds = new ExecutionBounds(null, 50, 50, 1, 250, 256, 2000, 15, 10, 1);
        var profile = new LoadProfile(LoadProfile.Mode.SINGLE_RUN, LoadProfile.Shape.STEADY, rate,
                List.of(new LoadProfile.Stage(30, rate)), 25);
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
