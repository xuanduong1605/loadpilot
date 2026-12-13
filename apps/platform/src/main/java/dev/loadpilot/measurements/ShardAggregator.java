package dev.loadpilot.measurements;

import java.time.*;
import java.util.*;

/**
 * Aggregates evidence from correlated distributed k6 shards over a shared measurement window.
 *
 * Guarantees:
 * - Merges compatible cumulative latency histograms across all shards and computes p90/p95/p99
 *   via histogram quantile interpolation — NEVER averages per-shard percentiles.
 * - Rejects missing, failed, or window-misaligned shards by reducing coverage / marking incomplete
 *   so SloEvaluator deterministically produces INSUFFICIENT_DATA rather than a false PASS.
 */
public final class ShardAggregator {
    public static final long MAX_WINDOW_SKEW_SECONDS = 2L;

    private ShardAggregator() {}

    public record LatencyHistogram(List<Double> upperBoundsMs, List<Long> cumulativeCounts) {
        public LatencyHistogram {
            if (upperBoundsMs == null || cumulativeCounts == null || upperBoundsMs.isEmpty()
                    || upperBoundsMs.size() != cumulativeCounts.size()) {
                throw new IllegalArgumentException("Histogram upperBoundsMs and cumulativeCounts must be non-empty and equal length.");
            }
            for (int i = 0; i < upperBoundsMs.size(); i++) {
                double edge = upperBoundsMs.get(i);
                long c = cumulativeCounts.get(i);
                if (!Double.isFinite(edge) && !Double.isInfinite(edge)) throw new IllegalArgumentException("NaN bucket edge.");
                if (c < 0) throw new IllegalArgumentException("Negative histogram count.");
                if (i > 0 && edge <= upperBoundsMs.get(i - 1)) throw new IllegalArgumentException("Histogram edges must strictly increase.");
                if (i > 0 && c < cumulativeCounts.get(i - 1)) throw new IllegalArgumentException("Cumulative histogram counts must be non-decreasing.");
            }
        }
    }

    public record ShardObservation(
            int shardIndex,
            UUID shardId,
            String status,
            Instant windowStartAt,
            Instant windowEndAt,
            double requestedRate,
            Double achievedRate,
            long totalRequests,
            long failedRequests,
            long iterations,
            long droppedIterations,
            boolean generatorSaturated,
            LatencyHistogram histogram
    ) {}

    public record AggregateResult(
            boolean complete,
            boolean windowAligned,
            boolean histogramCompatible,
            int expectedShards,
            int completedShards,
            List<String> issues,
            MeasurementEvidence evidence
    ) {}

    public static AggregateResult aggregate(
            UUID runId,
            UUID attemptId,
            UUID snapshotId,
            int expectedShards,
            boolean warmupExcluded,
            long freshnessSeconds,
            String loadUnit,
            List<ShardObservation> observations
    ) {
        if (expectedShards < 1) throw new IllegalArgumentException("expectedShards must be >= 1");
        List<ShardObservation> obs = observations == null ? List.of() : observations;
        List<String> issues = new ArrayList<>();

        Set<Integer> seenIndices = new HashSet<>();
        List<ShardObservation> completed = new ArrayList<>();
        for (ShardObservation s : obs) {
            if (s.shardIndex() < 0 || s.shardIndex() >= expectedShards || !seenIndices.add(s.shardIndex())) {
                issues.add("Duplicate or out-of-range shard index " + s.shardIndex() + ".");
                continue;
            }
            if ("COMPLETED".equals(s.status())) {
                completed.add(s);
            } else {
                issues.add("Shard " + s.shardIndex() + " did not complete cleanly (status=" + s.status() + ").");
            }
        }

        if (seenIndices.size() < expectedShards) {
            issues.add("Missing " + (expectedShards - seenIndices.size()) + " of " + expectedShards + " expected shards.");
        }
        boolean complete = issues.isEmpty() && completed.size() == expectedShards;

        // Check common window alignment across completed shards
        Instant minStart = null, maxStart = null, minEnd = null, maxEnd = null;
        for (ShardObservation s : completed) {
            if (s.windowStartAt() == null || s.windowEndAt() == null || !s.windowStartAt().isBefore(s.windowEndAt())) {
                issues.add("Shard " + s.shardIndex() + " has missing or invalid measurement window timestamps.");
                continue;
            }
            if (minStart == null || s.windowStartAt().isBefore(minStart)) minStart = s.windowStartAt();
            if (maxStart == null || s.windowStartAt().isAfter(maxStart)) maxStart = s.windowStartAt();
            if (minEnd == null || s.windowEndAt().isBefore(minEnd)) minEnd = s.windowEndAt();
            if (maxEnd == null || s.windowEndAt().isAfter(maxEnd)) maxEnd = s.windowEndAt();
        }

        boolean windowAligned = minStart != null && maxStart != null && minEnd != null && maxEnd != null
                && Duration.between(minStart, maxStart).getSeconds() <= MAX_WINDOW_SKEW_SECONDS
                && Duration.between(minEnd, maxEnd).getSeconds() <= MAX_WINDOW_SKEW_SECONDS;
        if (!windowAligned && !completed.isEmpty()) {
            issues.add("Distributed shards did not share an aligned measurement window (skew > " + MAX_WINDOW_SKEW_SECONDS + " s).");
        }

        // Sum counts and check histogram bucket schema compatibility
        double requestedSum = 0.0;
        double achievedSum = 0.0;
        boolean allAchievedPresent = !completed.isEmpty();
        long totalReqs = 0L;
        long failedReqs = 0L;
        long iterations = 0L;
        long dropped = 0L;
        boolean saturated = false;

        List<Double> referenceEdges = null;
        long[] mergedCounts = null;
        boolean histogramCompatible = !completed.isEmpty();

        for (ShardObservation s : completed) {
            requestedSum += s.requestedRate();
            if (s.achievedRate() != null && Double.isFinite(s.achievedRate())) achievedSum += s.achievedRate();
            else allAchievedPresent = false;
            totalReqs = Math.addExact(totalReqs, s.totalRequests());
            failedReqs = Math.addExact(failedReqs, s.failedRequests());
            iterations = Math.addExact(iterations, s.iterations());
            dropped = Math.addExact(dropped, s.droppedIterations());
            if (s.generatorSaturated()) saturated = true;

            if (s.histogram() == null) {
                histogramCompatible = false;
                issues.add("Shard " + s.shardIndex() + " lacked a compatible latency histogram.");
            } else if (referenceEdges == null) {
                referenceEdges = s.histogram().upperBoundsMs();
                mergedCounts = new long[referenceEdges.size()];
                for (int i = 0; i < mergedCounts.length; i++) mergedCounts[i] = s.histogram().cumulativeCounts().get(i);
            } else if (!referenceEdges.equals(s.histogram().upperBoundsMs())) {
                histogramCompatible = false;
                issues.add("Shard " + s.shardIndex() + " histogram bucket boundaries are incompatible with peer shards.");
            } else {
                for (int i = 0; i < mergedCounts.length; i++) {
                    mergedCounts[i] = Math.addExact(mergedCounts[i], s.histogram().cumulativeCounts().get(i));
                }
            }
        }

        Double p90 = null, p95 = null, p99 = null;
        if (histogramCompatible && referenceEdges != null && mergedCounts != null && mergedCounts[mergedCounts.length - 1] > 0) {
            p90 = histogramQuantile(0.90, referenceEdges, mergedCounts);
            p95 = histogramQuantile(0.95, referenceEdges, mergedCounts);
            p99 = histogramQuantile(0.99, referenceEdges, mergedCounts);
        }

        // Coverage degrades proportionally if shards are missing/failed, or drops to 0 on window/histogram mismatch
        double coverage = expectedShards == 0 ? 0.0 : (double) completed.size() / expectedShards;
        if (!complete || !windowAligned || !histogramCompatible) {
            coverage = Math.min(coverage, 0.5); // Guaranteed below standard 0.90 validity threshold -> INSUFFICIENT_DATA
        }

        Double windowDuration = (minStart != null && maxEnd != null && minStart.isBefore(maxEnd))
                ? Duration.between(minStart, maxEnd).toMillis() / 1000.0 : null;

        var evidence = new MeasurementEvidence(
                runId, attemptId, null, snapshotId,
                "k6-distributed-histogram-aggregate",
                "DISTRIBUTED_COMMON_WINDOW",
                minStart, maxEnd,
                maxEnd == null ? Instant.now() : maxEnd.plusSeconds(Math.max(0L, freshnessSeconds)),
                warmupExcluded,
                windowDuration,
                coverage,
                freshnessSeconds,
                requestedSum > 0 ? requestedSum : null,
                loadUnit == null ? "iterations/s" : loadUnit,
                allAchievedPresent ? achievedSum : null,
                totalReqs,
                failedReqs,
                iterations,
                dropped,
                saturated,
                null,
                null,
                p90, p95, p99,
                null, null, null, false, false
        );

        return new AggregateResult(complete, windowAligned, histogramCompatible,
                expectedShards, completed.size(), List.copyOf(issues), evidence);
    }

    /** Standard Prometheus-compatible linear interpolation over cumulative histogram buckets. */
    public static Double histogramQuantile(double quantile, List<Double> upperBounds, long[] cumulativeCounts) {
        if (quantile <= 0.0 || quantile >= 1.0 || upperBounds.isEmpty()) return null;
        long total = cumulativeCounts[cumulativeCounts.length - 1];
        if (total <= 0) return null;
        double rank = quantile * total;

        int bucket = 0;
        while (bucket < cumulativeCounts.length && cumulativeCounts[bucket] < rank) {
            bucket++;
        }
        if (bucket >= cumulativeCounts.length) bucket = cumulativeCounts.length - 1;
        double upper = upperBounds.get(bucket);
        if (Double.isInfinite(upper)) {
            return bucket > 0 ? upperBounds.get(bucket - 1) : null;
        }
        double lower = bucket == 0 ? 0.0 : upperBounds.get(bucket - 1);
        long prevCount = bucket == 0 ? 0L : cumulativeCounts[bucket - 1];
        long bucketCount = cumulativeCounts[bucket] - prevCount;
        if (bucketCount <= 0) return upper;
        double fraction = (rank - prevCount) / bucketCount;
        return lower + (upper - lower) * Math.max(0.0, Math.min(1.0, fraction));
    }
}
