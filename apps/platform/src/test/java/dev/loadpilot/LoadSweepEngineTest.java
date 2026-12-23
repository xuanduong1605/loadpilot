package dev.loadpilot;

import dev.loadpilot.loadtesting.*;
import dev.loadpilot.loadtesting.AdaptiveModels.*;
import dev.loadpilot.measurements.SloVerdict.Outcome;
import java.util.*;
import java.util.function.IntFunction;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;

/** Runs each search method against a fake service and checks exactly which loads it asks for. */
class LoadSweepEngineTest {
    private static final Config CONFIG = new Config(10, 55, 10, 2, 60, 60000, 30, 1);
    private static final IntFunction<Outcome> CAPACITY_32 = rate -> rate <= 32 ? Outcome.PASS : Outcome.FAIL;

    private record Session(List<Integer> loads, Decision end) {}

    private static Session run(Method method, Config config, IntFunction<Outcome> service) {
        List<TrialObservation> history = new ArrayList<>();
        List<Integer> loads = new ArrayList<>();
        var decision = AdaptiveLoadEngine.decide(method.version(), config, history, 0, false);
        while (decision.action() == Action.PROPOSE_LOAD) {
            assertThat(loads.size()).isLessThan(200);
            int rate = decision.proposedRate();
            loads.add(rate);
            history.add(new TrialObservation(loads.size(), rate, (double) rate, service.apply(rate), UUID.randomUUID(), 30, false, null));
            decision = AdaptiveLoadEngine.decide(method.version(), config, history, 0, false);
            assertThat(decision.algorithmVersion()).isEqualTo(method.version());
        }
        return new Session(loads, decision);
    }

    @Test void eachMethodTestsItsOwnLoadsAndFindsTheSameInterval() {
        var full = run(Method.FULL_SWEEP, CONFIG, CAPACITY_32);
        assertThat(full.loads()).containsExactly(10, 10, 20, 20, 30, 30, 40, 40, 50, 50, 55, 55);
        var stopping = run(Method.STOPPING_SWEEP, CONFIG, CAPACITY_32);
        assertThat(stopping.loads()).containsExactly(10, 10, 20, 20, 30, 30, 40, 40);
        var adaptive = run(Method.ADAPTIVE, CONFIG, CAPACITY_32);
        assertThat(adaptive.loads()).containsExactly(10, 10, 20, 20, 40, 40, 30, 30);
        for (var session : List.of(full, stopping, adaptive)) {
            assertThat(session.end().conclusion()).isEqualTo(Conclusion.BRACKETED_INTERVAL);
            assertThat(session.end().highestValidPassRate()).isEqualTo(30);
            assertThat(session.end().lowestValidFailRate()).isEqualTo(40);
        }
    }

    @Test void rangeEndsAreReportedTheSameWayByEveryMethod() {
        for (var method : Method.values()) {
            assertThat(run(method, CONFIG, rate -> Outcome.PASS).end().conclusion()).isEqualTo(Conclusion.ALL_PASS_LOWER_BOUND);
            assertThat(run(method, CONFIG, rate -> Outcome.FAIL).end().conclusion()).isEqualTo(Conclusion.NO_PASSING_LOAD_IN_RANGE);
        }
        assertThat(run(Method.STOPPING_SWEEP, CONFIG, rate -> Outcome.FAIL).loads()).containsExactly(10, 10);
        assertThat(run(Method.FULL_SWEEP, CONFIG, rate -> Outcome.FAIL).loads()).hasSize(12);
        var single = new Config(10, 10, 5, 1, 5, 600, 30, 1);
        assertThat(run(Method.FULL_SWEEP, single, rate -> Outcome.PASS).loads()).containsExactly(10);
    }

    @Test void disagreeingResultsUseBestOfThree() {
        var seen = new HashMap<Integer, Integer>();
        var session = run(Method.FULL_SWEEP, CONFIG, rate -> seen.merge(rate, 1, Integer::sum) == 1
                ? (CAPACITY_32.apply(rate) == Outcome.PASS ? Outcome.FAIL : Outcome.PASS) : CAPACITY_32.apply(rate));
        assertThat(session.loads()).hasSize(18);
        assertThat(session.end().contradictoryRates()).containsExactly(10, 20, 30, 40, 50, 55);
        assertThat(session.end().highestValidPassRate()).isEqualTo(30);
        assertThat(session.end().lowestValidFailRate()).isEqualTo(40);
    }

    @Test void undecidedLevelMattersOnlyAtTheBoundary() {
        // Undecided at 30, between pass 20 and fail 40: no boundary can be claimed. Only the full sweep keeps testing.
        IntFunction<Outcome> gapAt30 = rate -> rate == 30 ? Outcome.INSUFFICIENT_DATA : CAPACITY_32.apply(rate);
        var full = run(Method.FULL_SWEEP, CONFIG, gapAt30);
        assertThat(full.end().conclusion()).isEqualTo(Conclusion.INCONCLUSIVE_INSUFFICIENT_DATA);
        assertThat(full.loads()).contains(55);
        var stopping = run(Method.STOPPING_SWEEP, CONFIG, gapAt30);
        assertThat(stopping.end().conclusion()).isEqualTo(Conclusion.INCONCLUSIVE_INSUFFICIENT_DATA);
        assertThat(stopping.loads()).containsExactly(10, 10, 20, 20, 30, 30);
        // Undecided at 10 or 55: the full sweep still sees the boundary.
        for (int gap : new int[]{10, 55}) {
            var end = run(Method.FULL_SWEEP, CONFIG, rate -> rate == gap ? Outcome.INSUFFICIENT_DATA : CAPACITY_32.apply(rate)).end();
            assertThat(end.conclusion()).isEqualTo(Conclusion.BRACKETED_INTERVAL);
        }
    }

    @Test void passAboveAFailClaimsNoBoundary() {
        assertThat(run(Method.FULL_SWEEP, CONFIG, rate -> rate == 20 ? Outcome.FAIL : CAPACITY_32.apply(rate)).end().conclusion())
                .isEqualTo(Conclusion.INCONCLUSIVE_CONTRADICTORY);
    }

    @Test void budgetsAndCancellationStopASweep() {
        assertThat(run(Method.FULL_SWEEP, new Config(10, 55, 10, 2, 5, 60000, 30, 1), CAPACITY_32).end().conclusion()).isEqualTo(Conclusion.BUDGET_EXHAUSTED);
        assertThat(AdaptiveLoadEngine.decide(Method.FULL_SWEEP.version(), CONFIG, List.of(), 59990, false).conclusion()).isEqualTo(Conclusion.BUDGET_EXHAUSTED);
        assertThat(AdaptiveLoadEngine.decide(Method.STOPPING_SWEEP.version(), CONFIG, List.of(), 0, true).conclusion()).isEqualTo(Conclusion.CANCELLED);
    }
}
