package dev.loadpilot;

import dev.loadpilot.experiments.SloPolicy;
import dev.loadpilot.integrations.k6.ShardPlanner;
import dev.loadpilot.measurements.*;
import dev.loadpilot.measurements.ShardAggregator.*;
import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;

class DistributedShardingTest {
    @Test
    void shardPlannerPartitionsRateExactlyWithinAggregateResourceBounds() {
        var plan = ShardPlanner.plan(UUID.randomUUID(), UUID.randomUUID(), 100, 3, 250, 256, 1000, 1024);
        assertThat(plan.shards()).hasSize(3);
        int sum = plan.shards().stream().mapToInt(ShardPlanner.ShardAssignment::requestedRate).sum();
        assertThat(sum).isEqualTo(100);
        assertThat(plan.shards().get(0).requestedRate()).isEqualTo(34);
        assertThat(plan.shards().get(1).requestedRate()).isEqualTo(33);
        assertThat(plan.shards().get(2).requestedRate()).isEqualTo(33);
        assertThat(plan.aggregateCpuMillicores()).isEqualTo(750);
        assertThat(plan.aggregateMemoryMiB()).isEqualTo(768);

        // Rejects exceeding aggregate resource budget
        assertThatThrownBy(() -> ShardPlanner.plan(UUID.randomUUID(), UUID.randomUUID(), 100, 4, 300, 256, 1000, 1024))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Aggregate generator resources");
    }

    @Test
    void mergesCompatibleHistogramsWithoutAveragingPercentilesAndEvaluatesPass() {
        List<Double> edges = List.of(50.0, 100.0, 200.0, 500.0, Double.POSITIVE_INFINITY);
        Instant start = Instant.parse("2026-12-10T16:00:10Z");
        Instant end = Instant.parse("2026-12-10T16:00:40Z");

        // Shard 0: 900 fast requests (all <= 50ms)
        var h0 = new LatencyHistogram(edges, List.of(900L, 900L, 900L, 900L, 900L));
        // Shard 1: 100 slower requests (all in 200..500ms) -> p95 of Shard 1 alone is ~485ms, naive avg would be ~266ms (WRONG!)
        // True merged histogram has 1000 total requests: 900 in [0..50], 100 in [200..500] -> rank 950 is halfway through [200..500] = 350ms!
        var h1 = new LatencyHistogram(edges, List.of(0L, 0L, 0L, 100L, 100L));

        var s0 = new ShardObservation(0, UUID.randomUUID(), "COMPLETED", start, end, 30.0, 30.0, 900, 0, 900, 0, false, h0);
        var s1 = new ShardObservation(1, UUID.randomUUID(), "COMPLETED", start.plusSeconds(1), end.plusSeconds(1), 3.33, 3.33, 100, 5, 100, 0, false, h1);

        var agg = ShardAggregator.aggregate(UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(),
                2, true, 5L, "iterations/s", List.of(s0, s1));

        assertThat(agg.complete()).isTrue();
        assertThat(agg.windowAligned()).isTrue();
        assertThat(agg.histogramCompatible()).isTrue();
        assertThat(agg.evidence().totalRequests()).isEqualTo(1000L);
        assertThat(agg.evidence().failedRequests()).isEqualTo(5L);
        // Merged p95 is strictly 350.0 ms (not naive average of 47.5 and 485 = 266.25 ms!)
        assertThat(agg.evidence().p95LatencyMs()).isCloseTo(350.0, within(1e-6));

        var policy = new SloPolicy(SloPolicy.Percentile.P95, 300, 0.02,
                SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR, null, null, null, List.of());
        // With merged p95 = 350ms > 300ms -> FAIL (whereas naive averaged 266ms would falsely PASS!)
        assertThat(SloEvaluator.evaluate(policy, agg.evidence()).outcome()).isEqualTo(SloVerdict.Outcome.FAIL);
    }

    @Test
    void missingFailedOrMisalignedShardCannotJustifyPass() {
        List<Double> edges = List.of(50.0, 100.0, 200.0, Double.POSITIVE_INFINITY);
        Instant start = Instant.parse("2026-12-10T16:00:10Z");
        Instant end = Instant.parse("2026-12-10T16:00:40Z");
        var fast = new LatencyHistogram(edges, List.of(500L, 500L, 500L, 500L));
        var policy = new SloPolicy(SloPolicy.Percentile.P95, 250, 0.02,
                SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR, null, null, null, List.of());

        // 1. Missing shard 1 (only 1 of 2 reported)
        var s0 = new ShardObservation(0, UUID.randomUUID(), "COMPLETED", start, end, 20.0, 20.0, 500, 0, 500, 0, false, fast);
        var missing = ShardAggregator.aggregate(UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(),
                2, true, 5L, "iterations/s", List.of(s0));
        assertThat(missing.complete()).isFalse();
        assertThat(SloEvaluator.evaluate(policy, missing.evidence()).outcome()).isEqualTo(SloVerdict.Outcome.INSUFFICIENT_DATA);

        // 2. Window skewed by 15s between shards -> INSUFFICIENT_DATA
        var skewed = new ShardObservation(1, UUID.randomUUID(), "COMPLETED", start.plusSeconds(15), end.plusSeconds(15), 20.0, 20.0, 500, 0, 500, 0, false, fast);
        var misaligned = ShardAggregator.aggregate(UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(),
                2, true, 5L, "iterations/s", List.of(s0, skewed));
        assertThat(misaligned.windowAligned()).isFalse();
        assertThat(SloEvaluator.evaluate(policy, misaligned.evidence()).outcome()).isEqualTo(SloVerdict.Outcome.INSUFFICIENT_DATA);
    }
}
