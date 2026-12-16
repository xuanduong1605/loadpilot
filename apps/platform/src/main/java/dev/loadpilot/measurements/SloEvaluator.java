package dev.loadpilot.measurements;

import dev.loadpilot.experiments.SloPolicy;
import java.util.ArrayList;
import java.util.List;

/**
 * Pure deterministic SLO evaluator (no I/O, no clock reads, no mutable state).
 * Enforces validity-first semantics: missing, stale, zero-request, low-coverage, or
 * generator-saturated mandatory evidence yields INSUFFICIENT_DATA even when another
 * observed metric violates its threshold.
 */
public final class SloEvaluator {
    private SloEvaluator() {}

    public static SloVerdict.Evaluation evaluate(SloPolicy policy, MeasurementEvidence evidence) {
        return evaluate(policy, evidence, ValidityPolicy.defaults());
    }

    public static SloVerdict.Evaluation evaluate(SloPolicy policy, MeasurementEvidence evidence, ValidityPolicy validityPolicy) {
        if (policy == null) throw new IllegalArgumentException("SloPolicy is required.");
        if (evidence == null) throw new IllegalArgumentException("MeasurementEvidence is required.");
        ValidityPolicy rules = validityPolicy == null ? ValidityPolicy.defaults() : validityPolicy;

        List<String> validityReasons = new ArrayList<>();
        boolean saturated = evidence.generatorSaturated();

        // 1. Window & warm-up exclusion checks
        if (rules.requireWarmupExcluded() && !evidence.warmupExcluded()) {
            validityReasons.add("Warm-up period was not excluded from the measurement window.");
        }
        if (evidence.windowDurationSeconds() == null
                || !Double.isFinite(evidence.windowDurationSeconds())
                || evidence.windowDurationSeconds() <= 0.0) {
            validityReasons.add("Measurement window duration must be positive and finite.");
        }
        if (evidence.windowStartAt() == null || evidence.windowEndAt() == null
                || !evidence.windowStartAt().isBefore(evidence.windowEndAt())) {
            validityReasons.add("Measurement window start and end timestamps are missing or inverted.");
        }

        // 2. Request volume & count integrity
        if (evidence.totalRequests() == null) {
            validityReasons.add("Total request count is missing.");
        } else if (evidence.totalRequests() == 0L) {
            validityReasons.add("Zero requests were observed in the measurement window.");
        } else if (evidence.totalRequests() < 0L) {
            validityReasons.add("Total request count is negative.");
        } else if (evidence.totalRequests() < rules.minimumSampleCount()) {
            validityReasons.add("Observed request count (" + evidence.totalRequests()
                    + ") is below the required minimum (" + rules.minimumSampleCount() + ").");
        }

        if (evidence.failedRequests() == null || evidence.failedRequests() < 0L
                || (evidence.totalRequests() != null && evidence.failedRequests() > evidence.totalRequests())) {
            validityReasons.add("Failed request count is missing or out of bounds.");
        }

        // 3. Coverage & freshness
        if (evidence.coverageRatio() == null || !Double.isFinite(evidence.coverageRatio())
                || evidence.coverageRatio() < 0.0 || evidence.coverageRatio() > 1.0) {
            validityReasons.add("Measurement window coverage ratio is missing or invalid.");
        } else if (evidence.coverageRatio() < rules.minimumCoverageRatio()) {
            validityReasons.add(String.format("Measurement coverage (%.1f%%) is below the required %.1f%%.",
                    evidence.coverageRatio() * 100.0, rules.minimumCoverageRatio() * 100.0));
        }

        if (evidence.freshnessSeconds() == null || evidence.freshnessSeconds() < 0L) {
            validityReasons.add("Telemetry freshness age is missing or invalid.");
        } else if (evidence.freshnessSeconds() > rules.maximumFreshnessSeconds()) {
            validityReasons.add("Telemetry is stale (" + evidence.freshnessSeconds()
                    + " s old; maximum allowed is " + rules.maximumFreshnessSeconds() + " s).");
        }

        // 4. Generator capability & achieved load checks
        if (evidence.generatorSaturated()) {
            validityReasons.add("Load generator reported resource saturation; target capacity cannot be concluded.");
        }
        if (evidence.droppedIterations() != null && evidence.droppedIterations() > 0L) {
            long completed = evidence.iterations() != null && evidence.iterations() >= 0L ? evidence.iterations() : 0L;
            long scheduled = completed + evidence.droppedIterations();
            double dropRatio = scheduled > 0L ? (double) evidence.droppedIterations() / scheduled : 1.0;
            if (dropRatio > rules.maximumDroppedIterationRatio()) {
                saturated = true;
                validityReasons.add(String.format("Load generator dropped %.1f%% of scheduled iterations (max %.1f%%).",
                        dropRatio * 100.0, rules.maximumDroppedIterationRatio() * 100.0));
            }
        }
        Double achievedRatio = evidence.achievedToRequestedRatio();
        if (achievedRatio != null && achievedRatio < rules.minimumAchievedLoadRatio()) {
            saturated = true;
            validityReasons.add(String.format("Achieved load was %.1f%% of requested load (minimum required %.1f%%).",
                    achievedRatio * 100.0, rules.minimumAchievedLoadRatio() * 100.0));
        }
        if (evidence.generatorCpuUtilizationRatio() != null && Double.isFinite(evidence.generatorCpuUtilizationRatio())
                && evidence.generatorCpuUtilizationRatio() >= 0.95) {
            saturated = true;
            validityReasons.add("Load generator CPU utilization reached saturation (>= 95%).");
        }
        if (evidence.generatorMemoryUtilizationRatio() != null && Double.isFinite(evidence.generatorMemoryUtilizationRatio())
                && evidence.generatorMemoryUtilizationRatio() >= 0.95) {
            saturated = true;
            validityReasons.add("Load generator memory utilization reached saturation (>= 95%).");
        }

        // 5. Required latency percentile & monotonicity sanity
        Double selectedLatency = selectLatency(policy.latencyPercentile(), evidence);
        if (!validNonNegative(selectedLatency)) {
            validityReasons.add("Required latency percentile " + policy.latencyPercentile().name() + " is missing or invalid.");
        }
        if (!percentilesMonotonic(evidence)) {
            validityReasons.add("Latency percentiles violate non-decreasing order (p90 <= p95 <= p99).");
        }

        // 6. Required resource conditions (unavailable optional resources do NOT invalidate HTTP SLOs)
        List<SloPolicy.ResourceCondition> resourceConditions = policy.resourceConditions() == null
                ? List.of() : policy.resourceConditions();
        for (var rc : resourceConditions) {
            Double value = selectResource(rc.metric(), evidence);
            if (!evidence.resourceAvailable() || !evidence.resourceFresh() || !validNonNegative(value)) {
                validityReasons.add("Required target resource metric " + rc.metric().name()
                        + (evidence.resourceSource() != null && evidence.resourceSource().startsWith("PodMetrics check ")
                                ? " is unavailable. " + evidence.resourceSource()
                                : !evidence.resourceAvailable() ? " is unavailable."
                                : !evidence.resourceFresh() ? " is stale." : " is invalid."));
            }
        }

        // Compute canonical rates
        Double totalRps = evidence.totalThroughputRps();
        Double successfulRps = evidence.successfulThroughputRps();
        Double errorRatio = evidence.errorRatio();

        if (policy.throughputKind() != null) {
            Double selectedRps = policy.throughputKind() == SloPolicy.ThroughputKind.SUCCESSFUL ? successfulRps : totalRps;
            if (!validNonNegative(selectedRps)) {
                validityReasons.add("Required throughput metric (" + policy.throughputKind().name() + ") is unavailable.");
            }
        }

        // Build per-condition evaluations
        List<SloVerdict.ConditionResult> conditions = new ArrayList<>();
        String httpSource = evidence.source() == null || evidence.source().isBlank() ? "unknown" : evidence.source();
        String resourceSource = evidence.resourceSource() == null || evidence.resourceSource().isBlank()
                ? "unavailable" : evidence.resourceSource();

        // Latency condition
        conditions.add(evaluateLe(
                "LATENCY_" + policy.latencyPercentile().name(),
                policy.latencyPercentile().name() + " latency",
                selectedLatency,
                policy.latencyThresholdMs().doubleValue(),
                "ms",
                httpSource
        ));

        // Error ratio condition
        conditions.add(evaluateLe(
                "ERROR_RATIO",
                "HTTP error ratio (" + policy.successDefinition().name() + ")",
                errorRatio,
                policy.maximumErrorRatio(),
                "ratio",
                httpSource
        ));

        // Optional throughput condition
        if (policy.throughputKind() != null && policy.minimumThroughputRps() != null) {
            boolean successful = policy.throughputKind() == SloPolicy.ThroughputKind.SUCCESSFUL;
            Double actual = successful ? successfulRps : totalRps;
            conditions.add(evaluateGe(
                    successful ? "SUCCESSFUL_THROUGHPUT_RPS" : "TOTAL_THROUGHPUT_RPS",
                    successful ? "Successful throughput" : "Total throughput",
                    actual,
                    policy.minimumThroughputRps(),
                    "req/s",
                    httpSource
            ));
        }

        // Optional resource conditions
        for (var rc : resourceConditions) {
            boolean isCpu = rc.metric() == SloPolicy.ResourceMetric.CPU_USAGE_MILLICORES;
            Double actual = (evidence.resourceAvailable() && evidence.resourceFresh())
                    ? selectResource(rc.metric(), evidence) : null;
            conditions.add(evaluateLe(
                    rc.metric().name(),
                    isCpu ? "Target container CPU usage" : "Target container memory working set",
                    actual,
                    rc.threshold(),
                    isCpu ? "mCPU" : "MiB",
                    resourceSource
            ));
        }

        boolean valid = validityReasons.isEmpty();
        var validityCheck = new SloVerdict.ValidityCheck(
                valid,
                List.copyOf(validityReasons),
                evidence.warmupExcluded(),
                evidence.totalRequests(),
                evidence.coverageRatio(),
                evidence.freshnessSeconds(),
                saturated,
                achievedRatio
        );

        // Validity-first rule: invalid mandatory evidence ALWAYS yields INSUFFICIENT_DATA.
        SloVerdict.Outcome outcome;
        String summary;
        if (!valid) {
            outcome = SloVerdict.Outcome.INSUFFICIENT_DATA;
            summary = "Insufficient data: " + String.join(" ", validityReasons);
        } else {
            List<SloVerdict.ConditionResult> failed = conditions.stream()
                    .filter(c -> c.status() == SloVerdict.ConditionStatus.FAIL).toList();
            List<SloVerdict.ConditionResult> missing = conditions.stream()
                    .filter(c -> c.status() == SloVerdict.ConditionStatus.INSUFFICIENT_DATA).toList();
            if (!missing.isEmpty()) {
                outcome = SloVerdict.Outcome.INSUFFICIENT_DATA;
                summary = "Insufficient data: required condition evidence missing.";
            } else if (!failed.isEmpty()) {
                outcome = SloVerdict.Outcome.FAIL;
                summary = "SLO failed (" + failed.size() + " of " + conditions.size() + " conditions violated): "
                        + failed.stream().map(SloVerdict.ConditionResult::reason).reduce((a, b) -> a + " " + b).orElse("");
            } else {
                outcome = SloVerdict.Outcome.PASS;
                summary = "All " + conditions.size() + " SLO conditions passed on valid post-warm-up evidence.";
            }
        }

        return new SloVerdict.Evaluation(
                SloVerdict.ALGORITHM_VERSION,
                outcome,
                rules,
                validityCheck,
                totalRps,
                successfulRps,
                errorRatio,
                policy.latencyPercentile().name(),
                selectedLatency,
                List.copyOf(conditions),
                summary
        );
    }

    private static SloVerdict.ConditionResult evaluateLe(
            String metric, String label, Double actual, double threshold, String unit, String source) {
        if (!validNonNegative(actual)) {
            return new SloVerdict.ConditionResult(metric, label, null, threshold, "<=", unit,
                    SloVerdict.ConditionStatus.INSUFFICIENT_DATA, source, label + " measurement is unavailable or invalid.");
        }
        boolean pass = actual <= threshold;
        String reason = String.format("%s observed %.4f %s %s threshold %.4f %s.",
                label, actual, unit, pass ? "<=" : ">", threshold, unit);
        return new SloVerdict.ConditionResult(metric, label, actual, threshold, "<=", unit,
                pass ? SloVerdict.ConditionStatus.PASS : SloVerdict.ConditionStatus.FAIL, source, reason);
    }

    private static SloVerdict.ConditionResult evaluateGe(
            String metric, String label, Double actual, double threshold, String unit, String source) {
        if (!validNonNegative(actual)) {
            return new SloVerdict.ConditionResult(metric, label, null, threshold, ">=", unit,
                    SloVerdict.ConditionStatus.INSUFFICIENT_DATA, source, label + " measurement is unavailable or invalid.");
        }
        boolean pass = actual >= threshold;
        String reason = String.format("%s observed %.4f %s %s threshold %.4f %s.",
                label, actual, unit, pass ? ">=" : "<", threshold, unit);
        return new SloVerdict.ConditionResult(metric, label, actual, threshold, ">=", unit,
                pass ? SloVerdict.ConditionStatus.PASS : SloVerdict.ConditionStatus.FAIL, source, reason);
    }

    private static Double selectLatency(SloPolicy.Percentile percentile, MeasurementEvidence evidence) {
        return switch (percentile) {
            case P90 -> evidence.p90LatencyMs();
            case P95 -> evidence.p95LatencyMs();
            case P99 -> evidence.p99LatencyMs();
        };
    }

    private static Double selectResource(SloPolicy.ResourceMetric metric, MeasurementEvidence evidence) {
        return switch (metric) {
            case CPU_USAGE_MILLICORES -> evidence.cpuUsageMillicores();
            case MEMORY_WORKING_SET_MIB -> evidence.memoryWorkingSetMiB();
        };
    }

    private static boolean validNonNegative(Double value) {
        return value != null && Double.isFinite(value) && value >= 0.0;
    }

    private static boolean percentilesMonotonic(MeasurementEvidence e) {
        if (e.p90LatencyMs() != null && e.p95LatencyMs() != null && e.p90LatencyMs() > e.p95LatencyMs()) return false;
        if (e.p95LatencyMs() != null && e.p99LatencyMs() != null && e.p95LatencyMs() > e.p99LatencyMs()) return false;
        if (e.p90LatencyMs() != null && e.p99LatencyMs() != null && e.p90LatencyMs() > e.p99LatencyMs()) return false;
        return true;
    }
}
