package dev.loadpilot.ai;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.experiments.ExperimentSnapshots;
import dev.loadpilot.experiments.ExperimentSettingsApi;
import dev.loadpilot.experiments.ExecutionBounds;
import dev.loadpilot.experiments.LoadProfile;
import dev.loadpilot.experiments.SloPolicy;
import dev.loadpilot.scenarios.ScenarioApi;
import dev.loadpilot.scenarios.ScenarioStore;
import dev.loadpilot.experiments.RunPartialResults;
import dev.loadpilot.experiments.RunResults;
import dev.loadpilot.integrations.k6.K6LiveHttpMetrics;
import dev.loadpilot.integrations.k6.K6TerminalSummary;
import dev.loadpilot.measurements.MeasurementEvidence;
import dev.loadpilot.measurements.MeasurementService;
import dev.loadpilot.measurements.SloEvaluator;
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
import org.mockito.ArgumentCaptor;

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

    private static ExperimentSnapshots.Inputs fixtureInputs(SloPolicy policy) {
        int rate = 3;
        var at = OffsetDateTime.parse("2026-11-15T00:00:00Z");
        var target = new ExperimentSnapshots.TargetInput(UUID.randomUUID(), "Fixture", "https://fixture.invalid", "STAGING", "fixture", "api", "api", 1);
        var script = new ScenarioApi.Version(UUID.randomUUID(), "Script", 1, "fixture script", "a".repeat(64), "admin", at, true);
        var approved = new ScenarioStore.ApprovedVersion(script, UUID.randomUUID(), UUID.randomUUID(), "static-review-v1", "8.19.0", "admin", at);
        var settings = new ExperimentSettingsApi.Settings(rate, rate, 40, 10, policy.latencyThresholdMs(), policy.maximumErrorRatio(), 1, 2, 120);
        var bounds = new ExecutionBounds(null, 2, 10, 1, 250, 128, 500, 10, 5, 1);
        var profile = new LoadProfile(LoadProfile.Mode.SINGLE_RUN, LoadProfile.Shape.STEADY, rate, List.of(new LoadProfile.Stage(40, rate)), 30);
        return new ExperimentSnapshots.Inputs("experiment-input-v5", UUID.randomUUID(), 1, "SINGLE_RUN", target, approved,
                settings, "iterations/s", "constant-arrival-rate", 30, "<=", bounds, 55L, 1, profile, rate, policy);
    }

    @Test
    void capturedHttpWithMissingCpuPreservesReasonAndMixedComparisonsKeepBothScopes() throws Exception {
        var provider = mock(AssistantProvider.class);
        when(provider.analyzeRun(any(), any())).thenReturn("{\"findings\":[]}");
        var suggestions = newSuggestions(provider);
        try {
            var analysis = new AssistantRunAnalysis(json, suggestions);
            var view = viewWithWholeAndPartial();
            var cpu = new SloPolicy.ResourceCondition(SloPolicy.ResourceMetric.CPU_USAGE_MILLICORES, 100.0,
                    SloPolicy.ResourceScope.SELECTED_CONTAINER_ALL_DEPLOYMENT_PODS,
                    SloPolicy.ResourceAggregation.MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW, SloPolicy.ResourceOperator.LE);
            var success = SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR;
            var policy = new SloPolicy(SloPolicy.Percentile.P90, 250, 0.005, success,
                    SloPolicy.ThroughputKind.SUCCESSFUL, 2.0, SloPolicy.ThroughputOperator.GE, List.of(cpu));
            var end = view.result().evidence().startedAt().plusSeconds(40);
            var evidence = new MeasurementEvidence(view.runId(), UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(),
                    "k6_measurement_window", "POST_WARMUP_MEASUREMENT_WINDOW", end.minusSeconds(30), end, end,
                    true, 30.0, 1.0, 0L, 3.0, "iterations/s", 3.0, 90L, 0L, 90L, 0L, false, null, null,
                    2.94, 3.2, 5.0, null, null, null, false, false, 90L, 0L, null);
            evidence = evidence.withResourceDiagnostic("PodMetrics check FORBIDDEN at " + end + " (no sample timestamp).");
            var evaluation = SloEvaluator.evaluate(policy, evidence);
            assertThat(evaluation.outcome()).isEqualTo(SloVerdict.Outcome.INSUFFICIENT_DATA);
            assertThat(evaluation.validity().reasons()).singleElement().asString().contains("CPU_USAGE_MILLICORES");
            var missing = new MeasurementService.SavedVerdict(UUID.randomUUID(), view.runId(), evidence.attemptId(),
                    evidence.snapshotId(), evaluation.algorithmVersion(), evaluation.outcome(), evidence, evaluation,
                    "d".repeat(64), OffsetDateTime.now());
            var cpuView = new RunResults.View(view.runId(), "COMPLETED", evaluation.outcome().name(), "AVAILABLE", view.result(), null);
            var report = analysis.analyze("admin", cpuView, fixtureInputs(policy), missing);
            assertThat(report.sloContext().measurementWindowCaptured()).isTrue();
            assertThat(report.sloContext().verdictValid()).isFalse();
            assertThat(analysis.followUp(report).toString()).contains(evaluation.validity().reasons().getFirst(), "90 requests", "FORBIDDEN", end.toString())
                    .doesNotContain("CAPTURE_OR_PERSISTENCE_FAILED");

            var saved = failedMeasurementVerdict();
            var input = fixtureInputs(new SloPolicy(SloPolicy.Percentile.P99, 5, 0.005, success, null, null, null, List.of()));
            var other = viewWithWholeAndPartial();
            var matched = analysis.followUp(analysis.compare("admin", view, other, input, input, saved, saved));
            assertThat(matched.path("comparisonScope").asText()).isEqualTo("MEASUREMENT_WINDOW");
            assertThat(matched.path("observations").get(1).path("id").asText()).isEqualTo("COMPARISON_MEASUREMENT_WINDOW");
            var legacy = new RunResults.View(other.runId(), "COMPLETED", "UNEVALUATED", "AVAILABLE", other.result(), null);
            for (boolean first : List.of(true, false)) {
                var pair = analysis.compare("admin", first ? view : legacy, first ? legacy : view, input, input,
                        first ? saved : null, first ? null : saved);
                var context = analysis.followUp(pair);
                assertThat(context.path("configuredSlo").path("measurementWindowCaptured").booleanValue()).isEqualTo(first);
                assertThat(context.path("comparisonSlo").path("measurementWindowCaptured").booleanValue()).isEqualTo(!first);
                assertThat(context.path("comparisonScope").asText()).isEqualTo("WHOLE_RUN_INCLUDING_WARMUP_NOT_SLO");
                assertThat(context.path("comparisonVerdict").asText()).isEqualTo(first ? "UNEVALUATED" : "FAIL");
            }
        } finally {
            suggestions.close();
        }
    }

    @Test void lp11ComparisonExposesAuthoritativeAchievedIterationRateDistinctFromHttpThroughput() throws Exception {
        var provider = mock(AssistantProvider.class);
        when(provider.analyzeRun(any(), any())).thenReturn("{\"findings\":[]}");
        var suggestions = newSuggestions(provider);
        try {
            var analysis = new AssistantRunAnalysis(json, suggestions);
            var view = viewWithWholeAndPartial();
            var other = viewWithWholeAndPartial();
            var input = fixtureInputs(new SloPolicy(SloPolicy.Percentile.P95, 250, 0.01,
                    SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR, null, null, null, List.of()));

            // Two-request-per-iteration fixture: 3 iter/s achieved while HTTP throughput is 6 req/s
            Instant start = Instant.now().minusSeconds(40), end = start.plusSeconds(25);
            var twoReqEv = new MeasurementEvidence(
                    view.runId(), UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(),
                    "k6_measurement_window", "POST_WARMUP_MEASUREMENT_WINDOW",
                    start, end, end, true, 25.0, 1.0, 0L,
                    3.0, "iterations/s", 3.0, 150L, 0L, 75L, 0L,
                    false, null, null, 20.0, 40.0, 50.0,
                    null, null, null, false, false, 150L, 0L, null);
            var validEval = new SloVerdict.Evaluation(SloVerdict.ALGORITHM_VERSION, SloVerdict.Outcome.PASS,
                    ValidityPolicy.defaults(), new SloVerdict.ValidityCheck(true, List.of(), true, 150L, 1.0, 0L, false, 1.0),
                    6.0, 6.0, 0.0, "P95", 40.0, List.of(), "pass");
            var savedValid = new MeasurementService.SavedVerdict(UUID.randomUUID(), view.runId(), twoReqEv.attemptId(),
                    twoReqEv.snapshotId(), SloVerdict.ALGORITHM_VERSION, SloVerdict.Outcome.PASS, twoReqEv, validEval,
                    "a".repeat(64), OffsetDateTime.ofInstant(end, ZoneOffset.UTC));

            var compared = analysis.compare("admin", view, other, input, input, savedValid, savedValid);
            assertThat(compared.comparison().achievedLoadVerified()).isTrue();
            assertThat(compared.comparison().baselineAchievedIterationsPerSecond()).isEqualTo(3.0);
            assertThat(compared.comparison().candidateAchievedIterationsPerSecond()).isEqualTo(3.0);
            assertThat(compared.observations().getFirst().httpRequestsPerSecond()).isEqualTo(6.0);
            assertThat(compared.observations().getFirst().achievedIterationsPerSecond()).isEqualTo(3.0);

            // Legacy / missing measurement verdicts remain unverified
            var legacyCompared = analysis.compare("admin", view, other, input, input, null, null);
            assertThat(legacyCompared.comparison().achievedLoadVerified()).isFalse();
            assertThat(legacyCompared.comparison().baselineAchievedIterationsPerSecond()).isNull();
            assertThat(legacyCompared.comparison().candidateAchievedIterationsPerSecond()).isNull();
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

    @Test
    void comparisonIncludesSavedWindowedResourceMaximaAndProvenanceAndAllowsReadOnlyMcpuCitations() throws Exception {
        var provider = mock(AssistantProvider.class);
        var evidenceCaptor = ArgumentCaptor.forClass(JsonNode.class);
        when(provider.analyzeRun(evidenceCaptor.capture(), any())).thenReturn("""
                {"findings":[{
                  "hypothesis":"p95 latency increased from 55.15 ms to 132.45 ms at 5 iter/s while saved windowed CPU maxima stayed well below threshold (15.46 mCPU vs 24.80 mCPU; memory 170.94 vs 182.10 MiB).",
                  "suggestedCheck":"Inspect application traces for the latency jump since PodMetrics windowed CPU/memory maxima remained low.",
                  "evidenceIds":["MEASUREMENT_WINDOW","COMPARISON_MEASUREMENT_WINDOW"],
                  "suggestedChange":"REPEAT_MATCHED_RUN"
                }]}
                """);
        var suggestions = newSuggestions(provider);
        try {
            var analysis = new AssistantRunAnalysis(json, suggestions);
            var cpuCond = new SloPolicy.ResourceCondition(SloPolicy.ResourceMetric.CPU_USAGE_MILLICORES, 500.0,
                    SloPolicy.ResourceScope.SELECTED_CONTAINER_ALL_DEPLOYMENT_PODS,
                    SloPolicy.ResourceAggregation.MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW, SloPolicy.ResourceOperator.LE);
            var memCond = new SloPolicy.ResourceCondition(SloPolicy.ResourceMetric.MEMORY_WORKING_SET_MIB, 512.0,
                    SloPolicy.ResourceScope.SELECTED_CONTAINER_ALL_DEPLOYMENT_PODS,
                    SloPolicy.ResourceAggregation.MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW, SloPolicy.ResourceOperator.LE);
            var policy = new SloPolicy(SloPolicy.Percentile.P95, 250, 0.01,
                    SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR,
                    null, null, null, List.of(cpuCond, memCond));
            var inputs = fixtureInputs(policy);
            var baseView = viewWithWholeAndPartial();
            var candView = viewWithWholeAndPartial();
            var baseVerdict = resourcePassingVerdict(baseView.runId(), 55.15, 15.46, 170.94,
                    "MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW (10 samples, 22/25 s)");
            var candVerdict = resourcePassingVerdict(candView.runId(), 132.45, 24.80, 182.10,
                    "MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW (10 samples, 23/25 s)");

            var report = analysis.compare("admin", baseView, candView, inputs, inputs, baseVerdict, candVerdict);

            assertThat(report.status()).isEqualTo(AssistantRunAnalysis.Status.READY);
            assertThat(report.findings()).hasSize(1);
            assertThat(report.findings().getFirst().hypothesis()).contains("15.46 mCPU").contains("170.94");
            assertThat(report.observations().get(0).cpuUsageMillicores()).isEqualTo(15.46);
            assertThat(report.observations().get(0).memoryWorkingSetMiB()).isEqualTo(170.94);
            assertThat(report.observations().get(0).resourceAvailable()).isTrue();
            assertThat(report.observations().get(1).cpuUsageMillicores()).isEqualTo(24.80);
            assertThat(report.observations().get(1).memoryWorkingSetMiB()).isEqualTo(182.10);

            JsonNode sentEvidence = evidenceCaptor.getValue();
            assertThat(sentEvidence.path("observations").get(0).path("cpuUsageMillicores").asDouble()).isEqualTo(15.46);
            assertThat(sentEvidence.path("observations").get(1).path("memoryWorkingSetMiB").asDouble()).isEqualTo(182.10);
            assertThat(sentEvidence.path("observations").get(0).path("resourceSource").asText()).contains("10 samples");
            assertThat(sentEvidence.path("configuredSlo").path("resourceConditions")).hasSize(2);
            assertThat(sentEvidence.path("comparisonSlo").path("resourceConditions")).hasSize(2);
            assertThat(sentEvidence.path("configuredSlo").path("resourceConditions").get(0).path("actualValue").asDouble()).isEqualTo(15.46);

            // Scaling/tuning directives with mCPU/replicas remain strictly blocked.
            assertThat(AssistantRunAnalysis.recommendsResourceTuning("Observed peak CPU was 15.46 mCPU across 10 samples.")).isFalse();
            assertThat(AssistantRunAnalysis.recommendsResourceTuning("Set to 500 mCPU before rerunning.")).isTrue();
            assertThat(AssistantRunAnalysis.recommendsResourceTuning("Recommend 2 replicas for this service.")).isTrue();
        } finally {
            suggestions.close();
        }
    }

    @Test
    void analysisTitlesAndWindowFormattingProduceReadableOperatorCopy() {
        UUID runId = UUID.fromString("12345678-1234-4123-8123-123456789abc");
        var policy = new SloPolicy(SloPolicy.Percentile.P95, 250, 0.01,
                SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR, null, null, null, List.of());
        var inputs = fixtureInputs(policy);
        Instant start = Instant.parse("2026-12-21T07:42:00Z");
        Instant end = Instant.parse("2026-12-21T07:42:30Z");
        var obs = new AssistantRunAnalysis.Observation(
                AssistantRunAnalysis.EvidenceId.MEASUREMENT_WINDOW, start, end, 125L, 53.7, 0.0, 5.0);

        var singleReport = new AssistantRunAnalysis.Report(
                AssistantRunAnalysis.Status.READY, "COMPLETED", "FAIL", List.of(obs), List.of(), null, null, null);
        assertThat(AssistantApi.analysisTitle(false, runId, inputs, singleReport))
                .isEqualTo("Analysis · Fixture (Fail · 21 Dec 07:42 UTC)");
        assertThat(AssistantApi.analysisTitle(false, runId, null, singleReport))
                .isEqualTo("Analysis · Run 12345678 (Fail · 21 Dec 07:42 UTC)");

        var cmp = new AssistantRunAnalysis.Comparison(UUID.randomUUID(), "COMPLETED", "PASS", 3, null);
        var compareReport = new AssistantRunAnalysis.Report(
                AssistantRunAnalysis.Status.READY, "COMPLETED", "FAIL", List.of(obs), List.of(), cmp, null, null);
        assertThat(AssistantApi.analysisTitle(true, runId, inputs, compareReport))
                .isEqualTo("Compare · Fixture (Fail vs Pass · 21 Dec 07:42 UTC)");

        assertThat(AssistantGuide.formatUtcWindow(start, end))
                .isEqualTo("21 Dec 2026, 07:42:00–07:42:30 UTC");
        assertThat(AssistantGuide.formatUtcWindow(Instant.parse("2026-12-21T23:59:50Z"), Instant.parse("2026-12-22T00:00:20Z")))
                .isEqualTo("21 Dec 2026, 23:59:50 UTC to 22 Dec 2026, 00:00:20 UTC");
    }

    private static MeasurementService.SavedVerdict resourcePassingVerdict(
            UUID runId, double p95Ms, double cpuMillicores, double memoryMiB, String resourceSource) {
        UUID attemptId = UUID.randomUUID(), shardId = UUID.randomUUID(), snapshotId = UUID.randomUUID();
        Instant winStart = Instant.now().minusSeconds(50);
        Instant winEnd = winStart.plusSeconds(25);
        var ev = new MeasurementEvidence(
                runId, attemptId, shardId, snapshotId,
                "k6_measurement_window", "POST_WARMUP_MEASUREMENT_WINDOW",
                winStart, winEnd, winEnd, true, 25.0, 1.0, 0L,
                5.0, "iterations/s", 5.0, 125L, 0L, 125L, 0L,
                false, null, null,
                p95Ms * 0.9, p95Ms, p95Ms * 1.1,
                cpuMillicores, memoryMiB, resourceSource, true, true,
                125L, 0L, null);
        var validity = new SloVerdict.ValidityCheck(true, List.of(), true, 125L, 1.0, 0L, false, 1.0);
        var conditions = List.of(
                new SloVerdict.ConditionResult("CPU_USAGE_MILLICORES", "Target CPU maximum", cpuMillicores, 500.0, "<=", "mCPU",
                        SloVerdict.ConditionStatus.PASS, resourceSource, "Within CPU threshold."),
                new SloVerdict.ConditionResult("MEMORY_WORKING_SET_MIB", "Target memory maximum", memoryMiB, 512.0, "<=", "MiB",
                        SloVerdict.ConditionStatus.PASS, resourceSource, "Within memory threshold."));
        var eval = new SloVerdict.Evaluation(
                SloVerdict.ALGORITHM_VERSION, SloVerdict.Outcome.PASS, ValidityPolicy.defaults(),
                validity, 5.0, 5.0, 0.0, "P95", p95Ms, conditions, "All conditions passed.");
        return new MeasurementService.SavedVerdict(UUID.randomUUID(), runId, attemptId, snapshotId,
                SloVerdict.ALGORITHM_VERSION, SloVerdict.Outcome.PASS, ev, eval, "e".repeat(64),
                OffsetDateTime.ofInstant(winEnd, ZoneOffset.UTC));
    }
}
