package dev.loadpilot.measurements;

import java.util.List;

/** Deterministic SLO evaluation output with validity gates and per-condition provenance. */
public final class SloVerdict {
    public static final String ALGORITHM_VERSION = "slo-eval-v1";

    private SloVerdict() {}

    public enum Outcome { PASS, FAIL, INSUFFICIENT_DATA }

    public enum ConditionStatus { PASS, FAIL, INSUFFICIENT_DATA }

    public record ValidityCheck(
            boolean valid,
            List<String> reasons,
            boolean warmupExcluded,
            Long sampleCount,
            Double coverageRatio,
            Long freshnessSeconds,
            boolean generatorSaturated,
            Double achievedToRequestedRatio
    ) {}

    public record ConditionResult(
            String metric,
            String label,
            Double actualValue,
            Double thresholdValue,
            String operator,
            String unit,
            ConditionStatus status,
            String source,
            String reason
    ) {}

    public record Evaluation(
            String algorithmVersion,
            Outcome outcome,
            ValidityPolicy validityPolicy,
            ValidityCheck validity,
            Double totalThroughputRps,
            Double successfulThroughputRps,
            Double errorRatio,
            String selectedLatencyPercentile,
            Double selectedLatencyMs,
            List<ConditionResult> conditions,
            String summary
    ) {}
}
