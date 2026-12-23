package dev.loadpilot;

import dev.loadpilot.loadtesting.AdaptiveLoadEngine;
import dev.loadpilot.loadtesting.AdaptiveModels;
import dev.loadpilot.loadtesting.AdaptiveModels.*;
import dev.loadpilot.measurements.SloVerdict;
import java.util.*;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;

class AdaptiveLoadEngineTest {
    private static TrialObservation obs(int idx, int rate, SloVerdict.Outcome outcome) {
        return new TrialObservation(idx, rate, (double) rate, outcome, UUID.randomUUID(), 30L, false, null);
    }

    @Test
    void bracketDiscoveryAndBinaryRefinementConvergeWithinPrecisionStep() {
        var config = new Config(10, 100, 5, 1, 15, 1000, 30, 2);
        List<TrialObservation> history = new ArrayList<>();
        long elapsed = 0;
        // True capacity boundary: <= 32 passes, > 32 fails
        Decision decision;
        for (int i = 1; i <= 15; i++) {
            decision = AdaptiveLoadEngine.decide(config, history, elapsed, false);
            if (decision.action() == Action.STOP) break;
            int rate = decision.proposedRate();
            assertThat(rate).isBetween(config.minimumRate(), config.maximumRate());
            SloVerdict.Outcome outcome = rate <= 32 ? SloVerdict.Outcome.PASS : SloVerdict.Outcome.FAIL;
            history.add(obs(i, rate, outcome));
            elapsed += 30;
        }
        decision = AdaptiveLoadEngine.decide(config, history, elapsed, false);
        assertThat(decision.action()).isEqualTo(Action.STOP);
        assertThat(decision.conclusion()).isEqualTo(Conclusion.BRACKETED_INTERVAL);
        assertThat(decision.highestValidPassRate()).isLessThanOrEqualTo(32);
        assertThat(decision.lowestValidFailRate()).isGreaterThan(32);
        assertThat(decision.lowestValidFailRate() - decision.highestValidPassRate()).isLessThanOrEqualTo(config.precisionStep());
        // Deterministic replay produces identical decision
        assertThat(AdaptiveLoadEngine.decide(config, history, elapsed, false)).isEqualTo(decision);
    }

    @Test
    void allPassProvesLowerBoundWithoutInventingMaximum() {
        var config = new Config(10, 40, 5, 1, 10, 600, 30, 1);
        List<TrialObservation> history = List.of(
                obs(1, 10, SloVerdict.Outcome.PASS),
                obs(2, 20, SloVerdict.Outcome.PASS),
                obs(3, 40, SloVerdict.Outcome.PASS)
        );
        var decision = AdaptiveLoadEngine.decide(config, history, 90, false);
        assertThat(decision.conclusion()).isEqualTo(Conclusion.ALL_PASS_LOWER_BOUND);
        assertThat(decision.highestValidPassRate()).isEqualTo(40);
        assertThat(decision.lowestValidFailRate()).isNull();
        assertThat(decision.proposedRate()).isNull();
    }

    @Test
    void minimumLoadFailureReportsNoPassingLoadInRange() {
        var config = new Config(10, 100, 5, 2, 10, 600, 30, 1);
        // After 1 failure with repetitions=2, must repeat 10 before concluding
        var mid = AdaptiveLoadEngine.decide(config, List.of(obs(1, 10, SloVerdict.Outcome.FAIL)), 30, false);
        assertThat(mid.action()).isEqualTo(Action.PROPOSE_LOAD);
        assertThat(mid.proposedRate()).isEqualTo(10);

        var done = AdaptiveLoadEngine.decide(config, List.of(
                obs(1, 10, SloVerdict.Outcome.FAIL),
                obs(2, 10, SloVerdict.Outcome.FAIL)), 60, false);
        assertThat(done.conclusion()).isEqualTo(Conclusion.NO_PASSING_LOAD_IN_RANGE);
        assertThat(done.highestValidPassRate()).isNull();
        assertThat(done.lowestValidFailRate()).isEqualTo(10);
    }

    @Test
    void insufficientDataNeverMovesBoundariesOrAdvancesLoad() {
        var config = new Config(10, 100, 5, 1, 10, 600, 30, 1);
        var afterOne = AdaptiveLoadEngine.decide(config, List.of(
                obs(1, 10, SloVerdict.Outcome.PASS),
                obs(2, 20, SloVerdict.Outcome.INSUFFICIENT_DATA)), 60, false);
        assertThat(afterOne.action()).isEqualTo(Action.PROPOSE_LOAD);
        assertThat(afterOne.proposedRate()).isEqualTo(20); // retries same rate, does not increase
        assertThat(afterOne.highestValidPassRate()).isEqualTo(10);
        assertThat(afterOne.lowestValidFailRate()).isNull();

        var afterTwo = AdaptiveLoadEngine.decide(config, List.of(
                obs(1, 10, SloVerdict.Outcome.PASS),
                obs(2, 20, SloVerdict.Outcome.INSUFFICIENT_DATA),
                obs(3, 20, SloVerdict.Outcome.INSUFFICIENT_DATA)), 90, false);
        assertThat(afterTwo.action()).isEqualTo(Action.STOP);
        assertThat(afterTwo.conclusion()).isEqualTo(Conclusion.INCONCLUSIVE_INSUFFICIENT_DATA);
        assertThat(afterTwo.highestValidPassRate()).isEqualTo(10);
        assertThat(afterTwo.lowestValidFailRate()).isNull();
    }

    @Test
    void contradictoryAndNonMonotonicObservationsHaltRefinementAndRetainEvidence() {
        var config = new Config(10, 100, 5, 2, 10, 600, 30, 1);
        var noisy = AdaptiveLoadEngine.decide(AdaptiveModels.BRACKET_V1, config, List.of(
                obs(1, 10, SloVerdict.Outcome.PASS),
                obs(2, 10, SloVerdict.Outcome.FAIL)), 60, false);
        assertThat(noisy.conclusion()).isEqualTo(Conclusion.INCONCLUSIVE_CONTRADICTORY);
        assertThat(noisy.contradictoryRates()).containsExactly(10);

        var singleRep = new Config(10, 100, 5, 1, 10, 600, 30, 1);
        var nonMono = AdaptiveLoadEngine.decide(singleRep, List.of(
                obs(1, 20, SloVerdict.Outcome.FAIL),
                obs(2, 40, SloVerdict.Outcome.PASS)), 60, false);
        assertThat(nonMono.conclusion()).isEqualTo(Conclusion.INCONCLUSIVE_CONTRADICTORY);
    }

    private static List<TrialObservation> at(int rate, String results) {
        List<TrialObservation> out = new ArrayList<>();
        for (char c : results.toCharArray())
            out.add(obs(out.size() + 1, rate, c == 'P' ? SloVerdict.Outcome.PASS : c == 'F' ? SloVerdict.Outcome.FAIL : SloVerdict.Outcome.INSUFFICIENT_DATA));
        return out;
    }

    /** Best of 3 at the minimum load: a pass moves on to 20, a fail ends the search, anything open repeats 10. */
    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.CsvSource({
            "P,10,false", "F,10,false", "PP,20,false", "FF,0,false", "PF,10,true", "FP,10,true",
            "PFP,20,true", "FPP,20,true", "PFF,0,true", "FPF,0,true",
            "I,10,false", "PI,10,false", "PIP,20,false", "PFI,10,true", "PFIP,20,true", "FIPF,0,true"})
    void twoMatchingResultsDecideALoadInAnyOrder(String results, int next, boolean mixed) {
        var decision = AdaptiveLoadEngine.decide(new Config(10, 100, 5, 2, 20, 6000, 30, 2), at(10, results), 0, false);
        if (next == 0) {
            assertThat(decision.conclusion()).isEqualTo(Conclusion.NO_PASSING_LOAD_IN_RANGE);
        } else {
            assertThat(decision.proposedRate()).isEqualTo(next);
        }
        assertThat(decision.highestValidPassRate()).isEqualTo(next == 20 ? 10 : null);
        assertThat(decision.contradictoryRates()).isEqualTo(mixed ? List.of(10) : List.of());
        assertThat(decision.algorithmVersion()).isEqualTo("adaptive-bracket-v2");
    }

    @Test
    void insufficientResultsKeepTheirRetryLimitDuringATieBreak() {
        var config = new Config(10, 100, 5, 2, 20, 6000, 30, 1);
        assertThat(AdaptiveLoadEngine.decide(config, at(10, "PFI"), 0, false).proposedRate()).isEqualTo(10);
        assertThat(AdaptiveLoadEngine.decide(config, at(10, "PFII"), 0, false).conclusion()).isEqualTo(Conclusion.INCONCLUSIVE_INSUFFICIENT_DATA);
    }

    @Test
    void budgetCanEndBeforeATieIsBroken() {
        var decision = AdaptiveLoadEngine.decide(new Config(10, 100, 5, 2, 2, 6000, 30, 1), at(10, "PF"), 0, false);
        assertThat(decision.conclusion()).isEqualTo(Conclusion.BUDGET_EXHAUSTED);
        assertThat(decision.highestValidPassRate()).isNull();
        assertThat(decision.lowestValidFailRate()).isNull();
    }

    @Test
    void oneOddResultPerLoadStillEndsInTheRightInterval() {
        var config = new Config(10, 100, 5, 2, 60, 60000, 30, 1);
        List<TrialObservation> history = new ArrayList<>();
        Decision decision = AdaptiveLoadEngine.decide(config, history, 0, false);
        while (decision.action() == Action.PROPOSE_LOAD) {
            int rate = decision.proposedRate();
            boolean first = history.stream().noneMatch(t -> t.requestedRate() == rate);
            boolean truth = rate <= 32;
            history.add(obs(history.size() + 1, rate, truth != first ? SloVerdict.Outcome.PASS : SloVerdict.Outcome.FAIL));
            decision = AdaptiveLoadEngine.decide(config, history, 0, false);
        }
        assertThat(decision.conclusion()).isEqualTo(Conclusion.BRACKETED_INTERVAL);
        assertThat(decision.highestValidPassRate()).isLessThanOrEqualTo(32);
        assertThat(decision.lowestValidFailRate()).isGreaterThan(32);
        assertThat(decision.contradictoryRates()).hasSameSizeAs(decision.rateSummaries());
    }

    @Test
    void unknownVersionIsRefused() {
        assertThatThrownBy(() -> AdaptiveLoadEngine.decide("adaptive-bracket-v9", new Config(10, 100, 5, 2, 20, 6000, 30, 2), List.of(), 0, false))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void budgetExhaustionAndCancellationStopScheduling() {
        var config = new Config(10, 100, 1, 1, 2, 600, 30, 1);
        var trialExhausted = AdaptiveLoadEngine.decide(config, List.of(
                obs(1, 10, SloVerdict.Outcome.PASS),
                obs(2, 20, SloVerdict.Outcome.PASS)), 60, false);
        assertThat(trialExhausted.conclusion()).isEqualTo(Conclusion.BUDGET_EXHAUSTED);
        assertThat(trialExhausted.highestValidPassRate()).isEqualTo(20);

        var timeConfig = new Config(10, 100, 1, 1, 10, 50, 30, 1);
        var timeExhausted = AdaptiveLoadEngine.decide(timeConfig, List.of(
                obs(1, 10, SloVerdict.Outcome.PASS)), 30, false);
        assertThat(timeExhausted.conclusion()).isEqualTo(Conclusion.BUDGET_EXHAUSTED);

        var cancelled = AdaptiveLoadEngine.decide(config, List.of(obs(1, 10, SloVerdict.Outcome.PASS)), 30, true);
        assertThat(cancelled.conclusion()).isEqualTo(Conclusion.CANCELLED);
        assertThat(cancelled.proposedRate()).isNull();
    }
}
