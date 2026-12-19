package dev.loadpilot;

import dev.loadpilot.experiments.*;
import dev.loadpilot.measurements.*;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.assertThat;

class ResourceWindowCollectorTest {
    private static final ExperimentSnapshots.TargetInput TARGET = new ExperimentSnapshots.TargetInput(
            UUID.randomUUID(), "catalog", "http://192.0.2.2:8081", "STAGING", "order-lab", "catalog-deploy", "catalog", 1L);

    private static ResourceWindowCollector.Sample sample(
            Instant at, Instant metricAt, String uid, List<String> pods, Double cpu, Double memMib, ResourceDiagnostics.State state) {
        return new ResourceWindowCollector.Sample(UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(),
                at, metricAt, uid, pods.size(), pods, cpu, memMib, "Kubernetes Metrics API (PodMetrics)", state, "ok");
    }

    @Test void lp03ComputesMaximumOfPodSumOverPostWarmupWindowIgnoringWarmupSpikeAndEvaluatesPassFail() {
        Instant start = Instant.parse("2026-12-18T10:00:05Z");
        Instant end = Instant.parse("2026-12-18T10:00:30Z");
        var samples = List.of(
                // Warm-up spike BEFORE windowStart MUST be excluded!
                sample(start.minusSeconds(2), start.minusSeconds(3), "uid-1", List.of("pod-a", "pod-b"), 2500.0, 2048.0, ResourceDiagnostics.State.FRESH),
                sample(start.plusSeconds(2), start.plusSeconds(1), "uid-1", List.of("pod-a", "pod-b"), 180.0, 420.0, ResourceDiagnostics.State.FRESH),
                sample(start.plusSeconds(12), start.plusSeconds(11), "uid-1", List.of("pod-a", "pod-b"), 340.5, 512.25, ResourceDiagnostics.State.FRESH),
                sample(start.plusSeconds(22), start.plusSeconds(21), "uid-1", List.of("pod-a", "pod-b"), 290.0, 480.0, ResourceDiagnostics.State.FRESH)
        );
        var summary = ResourceWindowCollector.evaluateSamples(samples, start, end, TARGET);
        assertThat(summary.valid()).isTrue();
        assertThat(summary.maxCpuMillicores()).isEqualTo(340.5);
        assertThat(summary.maxMemoryMib()).isEqualTo(512.25);
        assertThat(summary.validSampleCount()).isEqualTo(3);
        assertThat(summary.deploymentUid()).isEqualTo("uid-1");
        assertThat(summary.source()).contains("MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW", "3 valid samples");

        var baseEvidence = new MeasurementEvidence(
                UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(),
                "k6-completed-logs", "MEASUREMENT_WINDOW_EXCLUDING_WARMUP",
                start, end, end, true, 25.0, 1.0, 0L,
                5.0, "iterations/s", 5.0, 125L, 0L, 125L, 0L,
                false, null, null, 20.0, 40.0, 50.0,
                null, null, null, false, false)
                .withResourceWindow(summary.maxCpuMillicores(), summary.maxMemoryMib(), summary.source(), true, true);

        var passingPolicy = new SloPolicy(SloPolicy.Percentile.P95, 250, 0.01,
                SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR, null, null, null,
                List.of(
                        new SloPolicy.ResourceCondition(SloPolicy.ResourceMetric.CPU_USAGE_MILLICORES, 500.0,
                                SloPolicy.ResourceScope.SELECTED_CONTAINER_ALL_DEPLOYMENT_PODS,
                                SloPolicy.ResourceAggregation.MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW,
                                SloPolicy.ResourceOperator.LE),
                        new SloPolicy.ResourceCondition(SloPolicy.ResourceMetric.MEMORY_WORKING_SET_MIB, 1024.0,
                                SloPolicy.ResourceScope.SELECTED_CONTAINER_ALL_DEPLOYMENT_PODS,
                                SloPolicy.ResourceAggregation.MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW,
                                SloPolicy.ResourceOperator.LE)
                ));
        assertThat(SloEvaluator.evaluate(passingPolicy, baseEvidence).outcome()).isEqualTo(SloVerdict.Outcome.PASS);

        var strictCpuPolicy = new SloPolicy(SloPolicy.Percentile.P95, 250, 0.01,
                SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR, null, null, null,
                List.of(new SloPolicy.ResourceCondition(SloPolicy.ResourceMetric.CPU_USAGE_MILLICORES, 300.0,
                        SloPolicy.ResourceScope.SELECTED_CONTAINER_ALL_DEPLOYMENT_PODS,
                        SloPolicy.ResourceAggregation.MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW,
                        SloPolicy.ResourceOperator.LE)));
        assertThat(SloEvaluator.evaluate(strictCpuPolicy, baseEvidence).outcome()).isEqualTo(SloVerdict.Outcome.FAIL);
    }

    @Test void lp03RejectsSinglePointSampleStaleForbiddenUidDriftAndInsufficientSpan() {
        Instant start = Instant.parse("2026-12-18T10:00:05Z");
        Instant end = Instant.parse("2026-12-18T10:00:30Z");

        // Single fresh point cannot establish window maximum
        var single = ResourceWindowCollector.evaluateSamples(
                List.of(sample(start.plusSeconds(10), start.plusSeconds(9), "uid-1", List.of("pod-a"), 100.0, 200.0, ResourceDiagnostics.State.FRESH)),
                start, end, TARGET);
        assertThat(single.valid()).isFalse();
        assertThat(single.diagnostic()).contains("single point sample");

        // Deployment UID drift mid-window
        var uidDrift = ResourceWindowCollector.evaluateSamples(List.of(
                sample(start.plusSeconds(2), start.plusSeconds(1), "uid-1", List.of("pod-a"), 100.0, 200.0, ResourceDiagnostics.State.FRESH),
                sample(start.plusSeconds(20), start.plusSeconds(19), "uid-2", List.of("pod-b"), 120.0, 210.0, ResourceDiagnostics.State.FRESH)),
                start, end, TARGET);
        assertThat(uidDrift.valid()).isFalse();
        assertThat(uidDrift.diagnostic()).contains("Deployment UID changed");

        // Forbidden PodMetrics sample
        var forbidden = ResourceWindowCollector.evaluateSamples(List.of(
                sample(start.plusSeconds(2), start.plusSeconds(1), "uid-1", List.of("pod-a"), 100.0, 200.0, ResourceDiagnostics.State.FRESH),
                sample(start.plusSeconds(15), null, null, List.of(), null, null, ResourceDiagnostics.State.FORBIDDEN)),
                start, end, TARGET);
        assertThat(forbidden.valid()).isFalse();
        assertThat(forbidden.diagnostic()).contains("FORBIDDEN");

        // Insufficient span across 25s window (2 samples 1s apart)
        var narrowSpan = ResourceWindowCollector.evaluateSamples(List.of(
                sample(start.plusSeconds(1), start.plusSeconds(1), "uid-1", List.of("pod-a"), 100.0, 200.0, ResourceDiagnostics.State.FRESH),
                sample(start.plusSeconds(2), start.plusSeconds(2), "uid-1", List.of("pod-a"), 110.0, 210.0, ResourceDiagnostics.State.FRESH)),
                start, end, TARGET);
        assertThat(narrowSpan.valid()).isFalse();
        assertThat(narrowSpan.diagnostic()).contains("covered only");
    }
}
