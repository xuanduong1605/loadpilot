package dev.loadpilot.measurements;

/**
 * Explicit bounded evidence validity rules checked before evaluating SLO thresholds.
 * Serialized alongside every verdict so thresholds are transparent and reproducible.
 */
public record ValidityPolicy(
        long minimumSampleCount,
        double minimumCoverageRatio,
        long maximumFreshnessSeconds,
        double minimumAchievedLoadRatio,
        double maximumDroppedIterationRatio,
        boolean requireWarmupExcluded
) {
    public ValidityPolicy {
        if (minimumSampleCount < 1) throw new IllegalArgumentException("minimumSampleCount must be >= 1");
        if (!Double.isFinite(minimumCoverageRatio) || minimumCoverageRatio <= 0.0 || minimumCoverageRatio > 1.0)
            throw new IllegalArgumentException("minimumCoverageRatio must be in (0, 1]");
        if (maximumFreshnessSeconds < 1) throw new IllegalArgumentException("maximumFreshnessSeconds must be >= 1");
        if (!Double.isFinite(minimumAchievedLoadRatio) || minimumAchievedLoadRatio <= 0.0 || minimumAchievedLoadRatio > 1.0)
            throw new IllegalArgumentException("minimumAchievedLoadRatio must be in (0, 1]");
        if (!Double.isFinite(maximumDroppedIterationRatio) || maximumDroppedIterationRatio < 0.0 || maximumDroppedIterationRatio > 1.0)
            throw new IllegalArgumentException("maximumDroppedIterationRatio must be in [0, 1]");
    }

    public static ValidityPolicy defaults() {
        return new ValidityPolicy(10L, 0.90, 120L, 0.85, 0.05, true);
    }
}
