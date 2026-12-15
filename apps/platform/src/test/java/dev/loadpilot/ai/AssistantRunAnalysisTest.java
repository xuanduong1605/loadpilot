package dev.loadpilot.ai;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.experiments.RunPartialResults;
import dev.loadpilot.experiments.RunResults;
import dev.loadpilot.integrations.k6.K6LiveHttpMetrics;
import dev.loadpilot.integrations.k6.K6TerminalSummary;
import dev.loadpilot.measurements.MeasurementEvidence;
import dev.loadpilot.measurements.MeasurementService;
import dev.loadpilot.measurements.SloVerdict;
import dev.loadpilot.measurements.ValidityPolicy;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class AssistantRunAnalysisTest {
    private final ObjectMapper json = new ObjectMapper();

    @Test
    void acceptsValidStructuredOutputIncludingReadOnlyCpuTelemetryChecksAndNullSuggestedChange() throws Exception {
        var provider = mock(AssistantProvider.class);
        when(provider.analyzeRun(any(), any())).thenReturn("""
                {"findings":[{
                  "hypothesis":"Measured post-warm-up p99 latency (5.02 ms) exceeded the 5 ms threshold by 0.02 ms across 89 requests with 0% HTTP errors.",
                  "suggestedCheck":"Collect target pod CPU/memory metrics and server-side latency traces during a matched repeat run.",
                  "evidenceIds":["MEASUREMENT_WINDOW"],
                  "suggestedChange":null
                }]}
                """);
        var suggestions = newSuggestions(provider);
        try {
            var analysis = new AssistantRunAnalysis(json, suggestions);
            var report = analysis.analyze("admin", viewWithWholeAndPartial(), null, failedMeasurementVerdict());

            assertThat(report.status()).isEqualTo(AssistantRunAnalysis.Status.READY);
            assertThat(report.providerIssue()).isNull();
            assertThat(report.verdict()).isEqualTo("FAIL");
            assertThat(report.observations()).hasSize(3);
            assertThat(report.findings()).hasSize(1);
            assertThat(report.findings().getFirst().suggestedCheck()).contains("CPU/memory metrics");
            assertThat(report.findings().getFirst().suggestedChange()).isNull();
            assertThat(report.findings().getFirst().evidenceIds()).containsExactly(AssistantRunAnalysis.EvidenceId.MEASUREMENT_WINDOW);
        } finally {
            suggestions.close();
        }
    }

    @Test
    void acceptsSchemaValidEmptyFindingsListWhileRetainingObservations() throws Exception {
        var provider = mock(AssistantProvider.class);
        when(provider.analyzeRun(any(), any())).thenReturn("{\"findings\":[]}");
        var suggestions = newSuggestions(provider);
        try {
            var analysis = new AssistantRunAnalysis(json, suggestions);
            var report = analysis.analyze("admin", viewWithWholeAndPartial(), null, failedMeasurementVerdict());

            assertThat(report.status()).isEqualTo(AssistantRunAnalysis.Status.READY);
            assertThat(report.providerIssue()).isNull();
            assertThat(report.findings()).isEmpty();
            assertThat(report.observations()).hasSize(3);
        } finally {
            suggestions.close();
        }
    }

    @Test
    void rejectsExplicitCpuOrReplicaTuningRecommendationsWhileRetainingDeterministicObservations() throws Exception {
        var provider = mock(AssistantProvider.class);
        var suggestions = newSuggestions(provider);
        try {
            var analysis = new AssistantRunAnalysis(json, suggestions);
            for (String disallowedCheck : List.of(
                    "Increase CPU limit on the catalog container to lower p99 latency.",
                    "Add 2 replicas to handle the steady load.",
                    "Scale replicas up during the measurement window.",
                    "Allocate 500mCPU to the deployment.",
                    "Apply CPU tuning before rerunning.")) {
                when(provider.analyzeRun(any(), any())).thenReturn(json.writeValueAsString(
                        Map.of("findings", List.of(Map.of(
                                "hypothesis", "Latency exceeded threshold slightly.",
                                "suggestedCheck", disallowedCheck,
                                "evidenceIds", List.of("MEASUREMENT_WINDOW"))))));
                var report = analysis.analyze("admin", viewWithWholeAndPartial(), null, failedMeasurementVerdict());
                assertThat(report.status()).as("check: %s", disallowedCheck).isEqualTo(AssistantRunAnalysis.Status.PROVIDER_UNAVAILABLE);
                assertThat(report.providerIssue()).isEqualTo(AssistantProvider.Issue.INVALID_RESPONSE);
                assertThat(report.findings()).isEmpty();
                assertThat(report.observations()).hasSize(3);
                assertThat(report.verdict()).isEqualTo("FAIL");
            }
        } finally {
            suggestions.close();
        }
    }

    @Test
    void rejectsMalformedTruncatedAndInvalidEvidenceReferences() throws Exception {
        var provider = mock(AssistantProvider.class);
        var suggestions = newSuggestions(provider);
        try {
            var analysis = new AssistantRunAnalysis(json, suggestions);
            for (String badReply : List.of(
                    "{\"findings\":[{\"hypothesis\":\"truncated",
                    "not json at all",
                    "{\"findings\":[{\"hypothesis\":\"Bad ref.\",\"suggestedCheck\":\"Check logs.\",\"evidenceIds\":[\"COMPARISON_WHOLE_RUN\"]}]}",
                    "{\"findings\":[{\"hypothesis\":\"Dup ref.\",\"suggestedCheck\":\"Check logs.\",\"evidenceIds\":[\"WHOLE_RUN\",\"WHOLE_RUN\"]}]}",
                    "{\"findings\":[{\"hypothesis\":\"Extra key.\",\"suggestedCheck\":\"Check logs.\",\"evidenceIds\":[\"WHOLE_RUN\"],\"unexpected\":true}]}")) {
                when(provider.analyzeRun(any(), any())).thenReturn(badReply);
                var report = analysis.analyze("admin", viewWithWholeAndPartial(), null, failedMeasurementVerdict());
                assertThat(report.status()).isEqualTo(AssistantRunAnalysis.Status.PROVIDER_UNAVAILABLE);
                assertThat(report.providerIssue()).isEqualTo(AssistantProvider.Issue.INVALID_RESPONSE);
                assertThat(report.findings()).isEmpty();
                assertThat(report.observations()).hasSize(3);
            }
        } finally {
            suggestions.close();
        }
    }

    private AssistantSuggestions newSuggestions(AssistantProvider provider) {
        @SuppressWarnings("unchecked")
        ObjectProvider<AssistantProvider> providerRef = mock(ObjectProvider.class);
        when(providerRef.getIfUnique()).thenReturn(provider);
        return new AssistantSuggestions(providerRef, "", new SimpleMeterRegistry());
    }

    private static RunResults.View viewWithWholeAndPartial() {
        UUID runId = UUID.randomUUID(), attemptId = UUID.randomUUID(), shardId = UUID.randomUUID(), planId = UUID.randomUUID();
        Instant started = Instant.now().minusSeconds(60);
        Instant finished = started.plusSeconds(41);
        var summary = new K6TerminalSummary.Summary(
                K6TerminalSummary.SCHEMA, runId, attemptId, shardId,
                "a".repeat(64), "b".repeat(64), 40000.0, 120L, 0.0, 120L, null,
                new K6TerminalSummary.DurationMs(1.1, 8.2, 2.2, 2.0, 2.5, 2.86, 7.53));
        var evidence = new RunResults.Evidence(runId, attemptId, shardId, planId, "a".repeat(64),
                "job-1", "pod-1", started, finished, 0,
                "k6 handleSummary / Kubernetes termination message", "WHOLE_RUN_INCLUDING_WARMUP_NOT_SLO",
                "AVAILABLE", summary);
        var saved = new RunResults.Saved(evidence, "c".repeat(64), OffsetDateTime.ofInstant(finished, ZoneOffset.UTC));
        var identity = new K6LiveHttpMetrics.Identity(runId, attemptId, shardId, "job-1");
        var partial = new RunPartialResults.Window(identity, planId, "a".repeat(64), "pod-1",
                started.plusSeconds(20), started.plusSeconds(30), started.plusSeconds(30),
                30, 0, 3.0, 2.9, 0.0, "k6-live-http", "k6-json-window", "PARTIAL_LIVE_SAMPLE");
        return new RunResults.View(runId, "COMPLETED", "FAIL", "AVAILABLE", saved, partial);
    }

    private static MeasurementService.SavedVerdict failedMeasurementVerdict() {
        UUID runId = UUID.randomUUID(), attemptId = UUID.randomUUID(), shardId = UUID.randomUUID(), snapshotId = UUID.randomUUID();
        Instant winStart = Instant.now().minusSeconds(50);
        Instant winEnd = winStart.plusSeconds(30);
        var ev = new MeasurementEvidence(
                runId, attemptId, shardId, snapshotId,
                "k6_measurement_window", "POST_WARMUP_MEASUREMENT_WINDOW",
                winStart, winEnd, winEnd, true, 30.0, 0.988, 0L,
                3.0, "iterations/s", 2.97, 89L, 0L, 89L, 0L,
                false, null, null,
                2.5, 2.86, 5.016,
                null, null, null, false, false,
                89L, 0L, null);
        var validity = new SloVerdict.ValidityCheck(true, List.of(), true, 89L, 0.988, 0L, false, 0.99);
        var eval = new SloVerdict.Evaluation(
                SloVerdict.ALGORITHM_VERSION, SloVerdict.Outcome.FAIL, ValidityPolicy.defaults(),
                validity, 2.97, 2.97, 0.0, "P99", 5.016, List.of(), "p99 5.016 ms exceeded 5 ms.");
        return new MeasurementService.SavedVerdict(UUID.randomUUID(), runId, attemptId, snapshotId,
                SloVerdict.ALGORITHM_VERSION, SloVerdict.Outcome.FAIL, ev, eval, "d".repeat(64),
                OffsetDateTime.ofInstant(winEnd, ZoneOffset.UTC));
    }
}
