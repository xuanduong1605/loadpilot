package dev.loadpilot.loadtesting;

import dev.loadpilot.loadtesting.AdaptiveModels.*;
import dev.loadpilot.measurements.SloVerdict;
import java.util.*;

/**
 * Pure deterministic Java adaptive capacity search engine (no I/O, no clock, no randomness).
 *
 * Guarantees:
 * - Only valid PASS/FAIL observations move passing/failing boundaries.
 * - INSUFFICIENT_DATA never updates boundaries and never increases load.
 * - v1 stops at the first load that both passed and failed. v2 repeats it until one result has the required count
 *   (at most 2 x repetitions - 1 valid trials) and still reports it as mixed.
 * - A verified pass above a verified fail always stops the search as contradictory.
 * - All-pass concludes a lower bound (>= maximumRate); min-load fail concludes no passing load in range.
 * - Finite trial and time budgets are strictly enforced before proposing any next trial.
 */
public final class AdaptiveLoadEngine {
    private AdaptiveLoadEngine() {}

    public static Decision decide(Config config, List<TrialObservation> observations, long elapsedSeconds, boolean cancelled) {
        return decide(AdaptiveModels.ALGORITHM_VERSION, config, observations, elapsedSeconds, cancelled);
    }

    /** Decides with the rules a session was started on. */
    public static Decision decide(String version, Config config, List<TrialObservation> observations, long elapsedSeconds, boolean cancelled) {
        if (Method.FULL_SWEEP.version().equals(version) || Method.STOPPING_SWEEP.version().equals(version))
            return LoadSweepEngine.decide(version, config, observations, elapsedSeconds, cancelled);
        boolean majority = AdaptiveModels.BRACKET_V2.equals(version);
        if (!majority && !AdaptiveModels.BRACKET_V1.equals(version))
            throw new IllegalArgumentException("Unknown adaptive algorithm version.");
        if (config == null) throw new IllegalArgumentException("Config is required.");
        List<TrialObservation> obs = observations == null ? List.of() : List.copyOf(observations);
        int usedTrials = obs.size();
        long elapsed = Math.max(0L, elapsedSeconds);

        Map<Integer, int[]> counts = counts(obs);

        List<RateSummary> summaries = new ArrayList<>();
        List<Integer> contradictoryRates = new ArrayList<>();
        Integer highestValidPass = null;
        Integer lowestValidFail = null;
        boolean nonMonotonic = false;

        for (var entry : counts.entrySet()) {
            int rate = entry.getKey();
            int pass = entry.getValue()[0];
            int fail = entry.getValue()[1];
            int insuff = entry.getValue()[2];
            boolean contradictory = pass > 0 && fail > 0;
            boolean verifiedPass = pass >= config.repetitions() && (majority ? fail < config.repetitions() : !contradictory);
            boolean verifiedFail = fail >= config.repetitions() && (majority ? pass < config.repetitions() : !contradictory);
            if (contradictory) contradictoryRates.add(rate);
            summaries.add(new RateSummary(rate, pass, fail, insuff, contradictory, verifiedPass, verifiedFail));
            if (verifiedFail && lowestValidFail == null) {
                lowestValidFail = rate;
            }
            if (verifiedPass) {
                if (lowestValidFail != null && rate > lowestValidFail) {
                    nonMonotonic = true;
                } else {
                    highestValidPass = rate;
                }
            }
        }

        List<Integer> contradictions = List.copyOf(contradictoryRates);
        List<RateSummary> summaryList = List.copyOf(summaries);

        // 1. Explicit cancellation stops immediately
        if (cancelled) {
            return stop(version, Conclusion.CANCELLED, highestValidPass, lowestValidFail, contradictions, summaryList,
                    usedTrials, elapsed, "Adaptive session was cancelled; no further load trials will be scheduled.");
        }

        // 2. Non-monotonicity or contradictory observations at any tested load halt refinement honestly
        if (nonMonotonic || (!majority && !contradictions.isEmpty())) {
            String reason = nonMonotonic
                    ? "Observed passing load above a previously verified failing load; binary refinement halted to preserve non-monotonic evidence."
                    : "Contradictory PASS and FAIL observations recorded at load rate(s) " + contradictions + "; noise retained without claiming a precise capacity boundary.";
            return stop(version, Conclusion.INCONCLUSIVE_CONTRADICTORY, highestValidPass, lowestValidFail, contradictions, summaryList,
                    usedTrials, elapsed, reason);
        }

        // 3. Check terminal capacity conclusions BEFORE consuming budget for another trial
        if (lowestValidFail != null && lowestValidFail <= config.minimumRate()) {
            return stop(version, Conclusion.NO_PASSING_LOAD_IN_RANGE, highestValidPass, lowestValidFail, contradictions, summaryList,
                    usedTrials, elapsed, "Minimum configured load (" + config.minimumRate() + ") failed SLO verification; no passing load was found in scope.");
        }
        if (highestValidPass != null && highestValidPass >= config.maximumRate()) {
            return stop(version, Conclusion.ALL_PASS_LOWER_BOUND, highestValidPass, lowestValidFail, contradictions, summaryList,
                    usedTrials, elapsed, "Maximum configured load (" + config.maximumRate() + ") passed all repetitions; observed capacity is at least " + highestValidPass + ".");
        }
        if (highestValidPass != null && lowestValidFail != null) {
            int width = lowestValidFail - highestValidPass;
            if (width <= config.precisionStep()) {
                return stop(version, Conclusion.BRACKETED_INTERVAL, highestValidPass, lowestValidFail, contradictions, summaryList,
                        usedTrials, elapsed, "Observed capacity interval [" + highestValidPass + ", " + lowestValidFail + ") narrowed within precision step " + config.precisionStep() + ".");
            }
        }

        // 4. Check insufficient-data retry cap on the last attempted load
        if (!obs.isEmpty()) {
            TrialObservation last = obs.getLast();
            int[] lastCounts = counts.get(last.requestedRate());
            if (last.outcome() == SloVerdict.Outcome.INSUFFICIENT_DATA) {
                int insuffCount = lastCounts[2];
                if (insuffCount > config.maxInsufficientRetriesPerLoad()) {
                    return stop(version, Conclusion.INCONCLUSIVE_INSUFFICIENT_DATA, highestValidPass, lowestValidFail, contradictions, summaryList,
                            usedTrials, elapsed, "Repeated insufficient-data observations (" + insuffCount + ") at load " + last.requestedRate() + "; boundaries were not advanced.");
                }
            }
        }

        // 5. Check remaining finite budgets before proposing any next trial
        if (usedTrials >= config.maximumTrials()) {
            return stop(version, Conclusion.BUDGET_EXHAUSTED, highestValidPass, lowestValidFail, contradictions, summaryList,
                    usedTrials, elapsed, "Trial budget exhausted (" + usedTrials + "/" + config.maximumTrials() + " trials).");
        }
        if (elapsed + config.trialDurationSeconds() > config.totalBudgetSeconds()) {
            return stop(version, Conclusion.BUDGET_EXHAUSTED, highestValidPass, lowestValidFail, contradictions, summaryList,
                    usedTrials, elapsed, "Remaining time budget (" + Math.max(0L, config.totalBudgetSeconds() - elapsed) + " s) cannot cover another trial (" + config.trialDurationSeconds() + " s).");
        }

        // 6. Propose next bounded load
        if (obs.isEmpty()) {
            return propose(version, config.minimumRate(), highestValidPass, lowestValidFail, contradictions, summaryList,
                    usedTrials, elapsed, "Starting adaptive search at minimum configured load " + config.minimumRate() + ".");
        }

        TrialObservation last = obs.getLast();
        int lastRate = last.requestedRate();
        int[] lastCounts = counts.get(lastRate);

        // Retry same load on INSUFFICIENT_DATA (never advance boundaries or increase load)
        if (last.outcome() == SloVerdict.Outcome.INSUFFICIENT_DATA) {
            return propose(version, lastRate, highestValidPass, lowestValidFail, contradictions, summaryList,
                    usedTrials, elapsed, "Retrying load " + lastRate + " after insufficient-data observation (boundaries unchanged).");
        }

        // Complete configured repetitions at the current load before moving
        if (majority && lastCounts[0] > 0 && lastCounts[1] > 0
                && lastCounts[0] < config.repetitions() && lastCounts[1] < config.repetitions()) {
            return propose(version, lastRate, highestValidPass, lowestValidFail, contradictions, summaryList,
                    usedTrials, elapsed, "Results at load " + lastRate + " disagree (" + lastCounts[0] + " pass, " + lastCounts[1]
                            + " fail); repeating until one result has " + config.repetitions() + ".");
        }
        if (lastCounts[0] > 0 && lastCounts[0] < config.repetitions() && lastCounts[1] < config.repetitions()) {
            return propose(version, lastRate, highestValidPass, lowestValidFail, contradictions, summaryList,
                    usedTrials, elapsed, "Repeating passing load " + lastRate + " (" + lastCounts[0] + "/" + config.repetitions() + " verified repetitions).");
        }
        if (lastCounts[1] > 0 && lastCounts[1] < config.repetitions() && lastCounts[0] < config.repetitions()) {
            return propose(version, lastRate, highestValidPass, lowestValidFail, contradictions, summaryList,
                    usedTrials, elapsed, "Repeating failing load " + lastRate + " (" + lastCounts[1] + "/" + config.repetitions() + " verified repetitions).");
        }

        // Binary refinement inside a valid monotonic bracket
        if (highestValidPass != null && lowestValidFail != null) {
            int mid = highestValidPass + (lowestValidFail - highestValidPass) / 2;
            if (mid <= highestValidPass || mid >= lowestValidFail || counts.containsKey(mid)) {
                return stop(version, Conclusion.BRACKETED_INTERVAL, highestValidPass, lowestValidFail, contradictions, summaryList,
                        usedTrials, elapsed, "No untested integer load remains between " + highestValidPass + " and " + lowestValidFail + ".");
            }
            return propose(version, mid, highestValidPass, lowestValidFail, contradictions, summaryList,
                    usedTrials, elapsed, "Refining valid bracket [" + highestValidPass + ", " + lowestValidFail + ") at midpoint " + mid + ".");
        }

        // Bracket discovery: step up within [minimumRate, maximumRate]
        if (highestValidPass != null) {
            int doubled = highestValidPass > config.maximumRate() / 2 ? config.maximumRate() : highestValidPass * 2;
            int stepped = Math.max(highestValidPass + config.precisionStep(), doubled);
            int next = Math.min(config.maximumRate(), stepped);
            if (next <= highestValidPass) {
                return stop(version, Conclusion.ALL_PASS_LOWER_BOUND, highestValidPass, lowestValidFail, contradictions, summaryList,
                        usedTrials, elapsed, "Reached upper load bound " + highestValidPass + " with all passing observations.");
            }
            return propose(version, next, highestValidPass, lowestValidFail, contradictions, summaryList,
                    usedTrials, elapsed, "Stepping up from verified passing load " + highestValidPass + " to " + next + " for bracket discovery.");
        }

        // Only failing loads above minimumRate exist -> step down toward minimumRate
        int nextDown = Math.max(config.minimumRate(), lowestValidFail / 2);
        if (nextDown >= lowestValidFail) nextDown = config.minimumRate();
        return propose(version, nextDown, highestValidPass, lowestValidFail, contradictions, summaryList,
                usedTrials, elapsed, "Stepping down from failing load " + lowestValidFail + " toward minimum bound at " + nextDown + ".");
    }

    /** Pass, fail and insufficient counts per requested rate, in rate order. */
    static Map<Integer, int[]> counts(List<TrialObservation> obs) {
        Map<Integer, int[]> counts = new TreeMap<>();
        for (TrialObservation t : obs) {
            int[] c = counts.computeIfAbsent(t.requestedRate(), k -> new int[3]);
            if (t.outcome() == SloVerdict.Outcome.PASS) c[0]++;
            else if (t.outcome() == SloVerdict.Outcome.FAIL) c[1]++;
            else c[2]++;
        }
        return counts;
    }

    private static Decision propose(String version, int nextRate, Integer highPass, Integer lowFail, List<Integer> contradictions,
                                    List<RateSummary> summaries, int usedTrials, long elapsed, String reason) {
        return new Decision(version, Action.PROPOSE_LOAD, nextRate, Conclusion.CONTINUE,
                highPass, lowFail, contradictions, summaries, usedTrials, elapsed, reason);
    }

    private static Decision stop(String version, Conclusion conclusion, Integer highPass, Integer lowFail, List<Integer> contradictions,
                                 List<RateSummary> summaries, int usedTrials, long elapsed, String reason) {
        return new Decision(version, Action.STOP, null, conclusion,
                highPass, lowFail, contradictions, summaries, usedTrials, elapsed, reason);
    }
}
