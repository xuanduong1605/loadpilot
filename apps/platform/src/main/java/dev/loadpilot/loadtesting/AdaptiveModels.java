package dev.loadpilot.loadtesting;

import dev.loadpilot.measurements.SloVerdict;
import java.util.List;
import java.util.UUID;

/** Pure domain contracts for deterministic bounded adaptive capacity testing. */
public final class AdaptiveModels {
    /** v1 stopped at the first load that both passed and failed. Kept so sessions started on it finish on it. */
    public static final String BRACKET_V1 = "adaptive-bracket-v1";
    /** v2 decides a load by majority: the first result seen `repetitions` times wins, so 2 means best of 3. */
    public static final String BRACKET_V2 = "adaptive-bracket-v2";
    public static final String ALGORITHM_VERSION = BRACKET_V2;

    /** How the next load is chosen. Sweeps are the comparison methods; all use the same best-of rule and trial path. */
    public enum Method {
        ADAPTIVE(ALGORITHM_VERSION), FULL_SWEEP("sweep-full-v1"), STOPPING_SWEEP("sweep-stopping-v1");

        private final String version;
        Method(String version) { this.version = version; }
        public String version() { return version; }
    }

    private AdaptiveModels() {}

    public enum Conclusion {
        CONTINUE,
        BRACKETED_INTERVAL,
        ALL_PASS_LOWER_BOUND,
        NO_PASSING_LOAD_IN_RANGE,
        INCONCLUSIVE_CONTRADICTORY,
        INCONCLUSIVE_INSUFFICIENT_DATA,
        BUDGET_EXHAUSTED,
        CANCELLED
    }

    public enum Action { PROPOSE_LOAD, STOP }

    public record Config(
            int minimumRate,
            int maximumRate,
            int precisionStep,
            int repetitions,
            int maximumTrials,
            long totalBudgetSeconds,
            long trialDurationSeconds,
            int maxInsufficientRetriesPerLoad
    ) {
        public Config {
            if (minimumRate < 1 || maximumRate < minimumRate)
                throw new IllegalArgumentException("Load rate bounds must satisfy 1 <= minimumRate <= maximumRate.");
            if (precisionStep < 1)
                throw new IllegalArgumentException("precisionStep must be >= 1.");
            if (repetitions < 1 || repetitions > 20)
                throw new IllegalArgumentException("repetitions must be in [1, 20].");
            if (maximumTrials < repetitions)
                throw new IllegalArgumentException("maximumTrials must cover at least one full repetition set.");
            if (trialDurationSeconds < 1 || totalBudgetSeconds < trialDurationSeconds)
                throw new IllegalArgumentException("totalBudgetSeconds must cover at least one trial.");
            if (maxInsufficientRetriesPerLoad < 0 || maxInsufficientRetriesPerLoad > 10)
                throw new IllegalArgumentException("maxInsufficientRetriesPerLoad must be in [0, 10].");
        }
    }

    public record TrialObservation(
            int trialIndex,
            int requestedRate,
            Double achievedRate,
            SloVerdict.Outcome outcome,
            UUID evidenceId,
            long elapsedSeconds,
            boolean generatorSaturated,
            String note
    ) {}

    public record RateSummary(
            int requestedRate,
            int passCount,
            int failCount,
            int insufficientCount,
            boolean contradictory,
            boolean verifiedPass,
            boolean verifiedFail
    ) {}

    public record Decision(
            String algorithmVersion,
            Action action,
            Integer proposedRate,
            Conclusion conclusion,
            Integer highestValidPassRate,
            Integer lowestValidFailRate,
            List<Integer> contradictoryRates,
            List<RateSummary> rateSummaries,
            int usedTrials,
            long elapsedSeconds,
            String reason
    ) {}
}
