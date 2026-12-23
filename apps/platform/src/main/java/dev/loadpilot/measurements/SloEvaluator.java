package dev.loadpilot.measurements;

import dev.loadpilot.experiments.SloPolicy;
import java.util.ArrayList;
import java.util.List;

/**
 * Pure deterministic SLO evaluator (no I/O, no clock reads, no mutable state).
 * Enforces validity-first semantics: missing, stale, zero-request, low-coverage, or
 * generator-saturated mandatory evidence yields INSUFFICIENT_DATA even when another
 * observed metric violates its threshold.
 *
 * Load that was not delivered in full (slo-eval-v2) is judged after every other validity check. If the generator
 * was measured and not overloaded, and the service broke a latency, error or resource limit at the load that did
 * arrive, the service is the limit: FAIL. Otherwise the cause is unproven: INSUFFICIENT_DATA. A missed throughput
 * minimum proves nothing here, because undelivered load lowers throughput by itself.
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
        List<String> deliveryShortfall = new ArrayList<>();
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
                deliveryShortfall.add(String.format("Load generator dropped %.1f%% of scheduled iterations (max %.1f%%).",
                        dropRatio * 100.0, rules.maximumDroppedIterationRatio() * 100.0));
            }
        }
        Double achievedRatio = evidence.achievedToRequestedRatio();
        if (achievedRatio != null && achievedRatio < rules.minimumAchievedLoadRatio()) {
            deliveryShortfall.add(String.format("Achieved load was %.1f%% of requested load (minimum required %.1f%%).",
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

        // Everything else must be valid before undelivered load can be blamed on the service.
        boolean serviceIsTheLimit = false;
        if (!deliveryShortfall.isEmpty()) {
            var generator = generatorState(evidence);
            boolean generatorCapable = !saturated
                    && (generator == GeneratorHealth.State.HEALTHY || generator == GeneratorHealth.State.NEAR_LIMIT);
            boolean breached = conditions.stream().anyMatch(c -> c.status() == SloVerdict.ConditionStatus.FAIL
                    && !c.metric().endsWith("_THROUGHPUT_RPS"));
            boolean complete = conditions.stream().noneMatch(c -> c.status() == SloVerdict.ConditionStatus.INSUFFICIENT_DATA);
            serviceIsTheLimit = validityReasons.isEmpty() && generatorCapable && breached && complete;
            if (!serviceIsTheLimit) {
                validityReasons.addAll(deliveryShortfall);
                if (!saturated && generator == GeneratorHealth.State.UNKNOWN) {
                    validityReasons.add("Generator health is unknown, so the missing load cannot be attributed to the service.");
                } else if (generatorCapable && !breached) {
                    boolean limitReached = evidence.generatorHealth() != null
                            && Boolean.TRUE.equals(evidence.generatorHealth().vuLimitReached());
                    validityReasons.add("The generator had spare CPU and memory and the service stayed within its limits; "
                            + (limitReached ? "all virtual users were in use, so raise the maximum virtual users."
                                    : "check the maximum virtual users."));
                }
            }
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
                        + failed.stream().map(SloVerdict.ConditionResult::reason).reduce((a, b) -> a + " " + b).orElse("")
                        + (serviceIsTheLimit ? " The requested load was not reached: " + String.join(" ", deliveryShortfall)
                                + " The generator was not overloaded, so the service is the limit." : "");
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

    private static GeneratorHealth.State generatorState(MeasurementEvidence evidence) {
        if (evidence.generatorHealth() != null) return evidence.generatorHealth().state();
        Double cpu = evidence.generatorCpuUtilizationRatio(), memory = evidence.generatorMemoryUtilizationRatio();
        return validNonNegative(cpu) && validNonNegative(memory)
                ? GeneratorHealth.classify(cpu, memory) : GeneratorHealth.State.UNKNOWN;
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
