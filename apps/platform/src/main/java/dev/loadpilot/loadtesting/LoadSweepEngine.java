package dev.loadpilot.loadtesting;

import dev.loadpilot.loadtesting.AdaptiveModels.*;
import java.util.*;

/**
 * Fixed-step sweeps used as comparison methods for adaptive search (pure, no I/O, no clock).
 *
 * Levels run from minimumRate upward by precisionStep and always include maximumRate. Every level uses the same
 * best-of rule and insufficient-data retry limit as adaptive search. A full sweep tests every level, also past a
 * level it could not decide. A stopping sweep ends at the first failing or undecidable level.
 */
final class LoadSweepEngine {
    private LoadSweepEngine() {}

    static List<Integer> levels(Config config) {
        List<Integer> levels = new ArrayList<>();
        for (long rate = config.minimumRate(); rate < config.maximumRate(); rate += config.precisionStep()) levels.add((int) rate);
        levels.add(config.maximumRate());
        return levels;
    }

    static Decision decide(String version, Config config, List<TrialObservation> observations, long elapsedSeconds, boolean cancelled) {
        if (config == null) throw new IllegalArgumentException("Config is required.");
        boolean stopAtFailure = Method.STOPPING_SWEEP.version().equals(version);
        List<TrialObservation> obs = observations == null ? List.of() : List.copyOf(observations);
        long elapsed = Math.max(0L, elapsedSeconds);
        Map<Integer, int[]> counts = AdaptiveLoadEngine.counts(obs);

        List<RateSummary> summaries = new ArrayList<>();
        List<Integer> mixed = new ArrayList<>();
        Integer highestPass = null, lowestFail = null;
        boolean passAboveFail = false;
        for (var entry : counts.entrySet()) {
            int rate = entry.getKey(), pass = entry.getValue()[0], fail = entry.getValue()[1];
            boolean verifiedPass = pass >= config.repetitions() && fail < config.repetitions();
            boolean verifiedFail = fail >= config.repetitions() && pass < config.repetitions();
            if (pass > 0 && fail > 0) mixed.add(rate);
            summaries.add(new RateSummary(rate, pass, fail, entry.getValue()[2], pass > 0 && fail > 0, verifiedPass, verifiedFail));
            if (verifiedFail && lowestFail == null) lowestFail = rate;
            if (verifiedPass && lowestFail == null) highestPass = rate;
            else if (verifiedPass) passAboveFail = true;
        }
        var state = new State(version, highestPass, lowestFail, List.copyOf(mixed), List.copyOf(summaries), obs.size(), elapsed);
        if (cancelled) return state.stop(Conclusion.CANCELLED, "The sweep was cancelled; no further load trials will be scheduled.");

        List<Integer> undecided = new ArrayList<>();
        List<Integer> levels = levels(config);
        for (int rate : levels) {
            int[] c = counts.getOrDefault(rate, new int[3]);
            if (c[1] >= config.repetitions()) {
                if (stopAtFailure) break;
                continue;
            }
            if (c[0] >= config.repetitions()) continue;
            if (c[2] > config.maxInsufficientRetriesPerLoad()) {
                undecided.add(rate);
                if (stopAtFailure) break;
                continue;
            }
            if (obs.size() >= config.maximumTrials())
                return state.stop(Conclusion.BUDGET_EXHAUSTED, "Trial budget exhausted (" + obs.size() + "/" + config.maximumTrials() + " trials) before load " + rate + " was decided.");
            if (elapsed + config.trialDurationSeconds() > config.totalBudgetSeconds())
                return state.stop(Conclusion.BUDGET_EXHAUSTED, "Remaining time budget cannot cover another trial (" + config.trialDurationSeconds() + " s) at load " + rate + ".");
            return new Decision(version, Action.PROPOSE_LOAD, rate, Conclusion.CONTINUE, highestPass, lowestFail, state.mixed(), state.summaries(),
                    obs.size(), elapsed, "Sweep level " + (levels.indexOf(rate) + 1) + " of " + levels.size() + " at load " + rate
                            + " (" + c[0] + " pass, " + c[1] + " fail, " + config.repetitions() + " matching needed).");
        }

        if (passAboveFail)
            return state.stop(Conclusion.INCONCLUSIVE_CONTRADICTORY, "A load above the lowest failing load (" + lowestFail + ") passed; no single capacity boundary is claimed.");
        // An undecided level matters only where the boundary could lie: above the highest pass and below the lowest fail.
        for (int rate : undecided)
            if ((highestPass == null || rate > highestPass) && (lowestFail == null || rate < lowestFail))
                return state.stop(Conclusion.INCONCLUSIVE_INSUFFICIENT_DATA, "Load " + rate + " stayed without sufficient data after " + counts.get(rate)[2] + " attempts, so the boundary is not established.");
        if (lowestFail == null)
            return state.stop(Conclusion.ALL_PASS_LOWER_BOUND, "Maximum configured load (" + config.maximumRate() + ") passed; observed capacity is at least " + highestPass + ".");
        if (highestPass == null)
            return state.stop(Conclusion.NO_PASSING_LOAD_IN_RANGE, "Minimum configured load (" + config.minimumRate() + ") failed; no passing load was found in range.");
        return state.stop(Conclusion.BRACKETED_INTERVAL, "Observed capacity interval [" + highestPass + ", " + lowestFail + ") at sweep step " + config.precisionStep() + ".");
    }

    private record State(String version, Integer highestPass, Integer lowestFail, List<Integer> mixed, List<RateSummary> summaries, int used, long elapsed) {
        Decision stop(Conclusion conclusion, String reason) {
            return new Decision(version, Action.STOP, null, conclusion, highestPass, lowestFail, mixed, summaries, used, elapsed, reason);
        }
    }
}
