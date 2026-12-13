package dev.loadpilot;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.experiments.SloPolicy;
import dev.loadpilot.measurements.*;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;

class SloEvaluatorTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test
    void goldenDatasetsMatchIndependentExpectedOutcomesAndAreDeterministic() throws Exception {
        Path fixture = Path.of("../../testing/fixtures/metrics/golden-slo-datasets.json").normalize();
        if (!Files.exists(fixture)) fixture = Path.of("testing/fixtures/metrics/golden-slo-datasets.json");
        JsonNode root = JSON.readTree(Files.readString(fixture));
        assertThat(root.path("cases").size()).isGreaterThanOrEqualTo(12);

        for (JsonNode tc : root.path("cases")) {
            String id = tc.path("id").asText();
            SloVerdict.Outcome expected = SloVerdict.Outcome.valueOf(tc.path("expectedOutcome").asText());
            SloPolicy policy = parsePolicy(tc.path("policy"));
            MeasurementEvidence evidence = parseEvidence(tc.path("evidence"));

            SloVerdict.Evaluation first = SloEvaluator.evaluate(policy, evidence);
            SloVerdict.Evaluation second = SloEvaluator.evaluate(policy, evidence);

            assertThat(first.outcome()).as("case %s", id).isEqualTo(expected);
            assertThat(first).as("deterministic replay for %s", id).isEqualTo(second);
            assertThat(first.algorithmVersion()).isEqualTo(SloVerdict.ALGORITHM_VERSION);
        }
    }

    @Test
    void totalAndSuccessfulThroughputAndErrorRatioFollowExactFormulas() {
        Instant start = Instant.parse("2026-12-10T10:00:00Z");
        var ev = new MeasurementEvidence(
                UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(),
                "prometheus+k6", "MEASUREMENT_WINDOW_EXCLUDING_WARMUP",
                start, start.plusSeconds(20), start.plusSeconds(25), true, 20.0, 1.0, 5L,
                100.0, "iterations/s", 98.0, 2000L, 40L, 2000L, 0L, false, 0.35, 0.40,
                80.0, 110.0, 160.0, 350.0, 128.0, "prometheus", true, true);
        assertThat(ev.totalThroughputRps()).isCloseTo(100.0, within(1e-9));
        assertThat(ev.successfulThroughputRps()).isCloseTo(98.0, within(1e-9));
        assertThat(ev.errorRatio()).isCloseTo(0.02, within(1e-9));
        assertThat(ev.achievedToRequestedRatio()).isCloseTo(0.98, within(1e-9));
    }

    @Test
    void nonMonotonicPercentilesAndHighGeneratorCpuFailValidity() {
        Instant start = Instant.parse("2026-12-10T10:00:00Z");
        var policy = new SloPolicy(SloPolicy.Percentile.P95, 300, 0.05,
                SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR, null, null, null, List.of());

        var badOrder = new MeasurementEvidence(
                UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(),
                "k6", "WINDOW", start, start.plusSeconds(30), start.plusSeconds(32),
                true, 30.0, 1.0, 2L, 50.0, "iterations/s", 50.0, 1500L, 0L, 1500L, 0L,
                false, 0.2, 0.2, 200.0, 150.0, 250.0, null, null, null, false, false);
        var badOrderVerdict = SloEvaluator.evaluate(policy, badOrder);
        assertThat(badOrderVerdict.outcome()).isEqualTo(SloVerdict.Outcome.INSUFFICIENT_DATA);
        assertThat(badOrderVerdict.validity().reasons()).anyMatch(r -> r.contains("non-decreasing"));

        var saturatedGen = new MeasurementEvidence(
                UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(),
                "k6", "WINDOW", start, start.plusSeconds(30), start.plusSeconds(32),
                true, 30.0, 1.0, 2L, 50.0, "iterations/s", 50.0, 1500L, 0L, 1500L, 0L,
                false, 0.97, 0.4, 80.0, 100.0, 140.0, null, null, null, false, false);
        var satVerdict = SloEvaluator.evaluate(policy, saturatedGen);
        assertThat(satVerdict.outcome()).isEqualTo(SloVerdict.Outcome.INSUFFICIENT_DATA);
        assertThat(satVerdict.validity().generatorSaturated()).isTrue();
    }

    private static SloPolicy parsePolicy(JsonNode node) {
        var pct = SloPolicy.Percentile.valueOf(node.path("latencyPercentile").asText("P95"));
        int lat = node.path("latencyThresholdMs").asInt();
        double err = node.path("maximumErrorRatio").asDouble();
        SloPolicy.ThroughputKind kind = node.hasNonNull("throughputKind")
                ? SloPolicy.ThroughputKind.valueOf(node.path("throughputKind").asText()) : null;
        Double minRps = node.hasNonNull("minimumThroughputRps") ? node.path("minimumThroughputRps").asDouble() : null;
        SloPolicy.ThroughputOperator op = kind != null ? SloPolicy.ThroughputOperator.GE : null;
        List<SloPolicy.ResourceCondition> resources = new ArrayList<>();
        for (JsonNode rc : node.path("resourceConditions")) {
            resources.add(new SloPolicy.ResourceCondition(
                    SloPolicy.ResourceMetric.valueOf(rc.path("metric").asText()),
                    rc.path("threshold").asDouble(),
                    SloPolicy.ResourceScope.SELECTED_CONTAINER_ALL_DEPLOYMENT_PODS,
                    SloPolicy.ResourceAggregation.MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW,
                    SloPolicy.ResourceOperator.LE));
        }
        return new SloPolicy(pct, lat, err, SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR,
                kind, minRps, op, resources);
    }

    private static MeasurementEvidence parseEvidence(JsonNode node) {
        Instant start = Instant.parse("2026-12-10T10:00:00Z");
        double dur = node.path("windowDurationSeconds").asDouble(30.0);
        Instant end = start.plusMillis((long) (dur * 1000.0));
        long fresh = node.path("freshnessSeconds").asLong(0L);
        return new MeasurementEvidence(
                UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(),
                "golden-fixture", node.path("warmupExcluded").asBoolean() ? "MEASUREMENT_WINDOW_EXCLUDING_WARMUP" : "WHOLE_RUN",
                start, end, end.plusSeconds(fresh),
                node.path("warmupExcluded").asBoolean(),
                dur,
                optDouble(node, "coverageRatio"),
                fresh,
                optDouble(node, "requestedLoadRate"),
                "iterations/s",
                optDouble(node, "achievedLoadRate"),
                optLong(node, "totalRequests"),
                optLong(node, "failedRequests"),
                optLong(node, "iterations"),
                optLong(node, "droppedIterations"),
                node.path("generatorSaturated").asBoolean(false),
                optDouble(node, "generatorCpuUtilizationRatio"),
                optDouble(node, "generatorMemoryUtilizationRatio"),
                optDouble(node, "p90LatencyMs"),
                optDouble(node, "p95LatencyMs"),
                optDouble(node, "p99LatencyMs"),
                optDouble(node, "cpuUsageMillicores"),
                optDouble(node, "memoryWorkingSetMiB"),
                node.path("resourceAvailable").asBoolean(false) ? "prometheus" : null,
                node.path("resourceAvailable").asBoolean(false),
                node.path("resourceFresh").asBoolean(false));
    }

    private static Double optDouble(JsonNode node, String field) {
        return node.hasNonNull(field) ? node.path(field).asDouble() : null;
    }

    private static Long optLong(JsonNode node, String field) {
        return node.hasNonNull(field) ? node.path(field).asLong() : null;
    }
}
