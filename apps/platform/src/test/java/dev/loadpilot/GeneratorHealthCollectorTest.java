package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.datatype.jsr310.JavaTimeModule;
import dev.loadpilot.experiments.*;
import dev.loadpilot.experiments.GeneratorHealthCollector.Sample;
import dev.loadpilot.experiments.GeneratorHealthCollector.State;
import dev.loadpilot.measurements.*;
import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;

class GeneratorHealthCollectorTest {
    private static final Instant START = Instant.parse("2026-12-23T10:00:10Z"), END = START.plusSeconds(120);
    private static final ExecutionBounds BOUNDS = new ExecutionBounds(null, 10, 50, 1, 500, 200, 2000, 30, 5, 1);

    private static Sample ready(int second, double cpu, double memory) {
        return new Sample(START.plusSeconds(second + 3), START.plusSeconds(second), "pod-1", cpu, memory, State.READY);
    }
    private static Sample failed(int second, State state) {
        return new Sample(START.plusSeconds(second), null, null, null, null, state);
    }
    private static GeneratorHealth evaluate(Sample... samples) {
        return GeneratorHealthCollector.evaluate(List.of(samples), START, END, BOUNDS);
    }
    private static MeasurementEvidence evidence() {
        return new MeasurementEvidence(UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(),
                "k6", "MEASUREMENT_WINDOW_EXCLUDING_WARMUP", START, END, END, true, 120.0, 1.0, 0L,
                5.0, "iterations/s", 5.0, 600L, 0L, 600L, 0L, false, null, null, 20.0, 40.0, 50.0,
                null, null, null, false, false);
    }
    private static SloVerdict.Outcome outcome(MeasurementEvidence evidence) {
        return SloEvaluator.evaluate(new SloPolicy(SloPolicy.Percentile.P95, 250, 0.01,
                SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR, null, null, null, List.of()), evidence).outcome();
    }

    @Test void healthyUsesThePeakInsideTheWindowAndIgnoresWarmup() {
        var health = evaluate(ready(-5, 499, 199), ready(5, 100, 50), ready(60, 200, 60), ready(110, 150, 70));
        assertThat(health.state()).isEqualTo(GeneratorHealth.State.HEALTHY);
        assertThat(health.readings()).isEqualTo(3);
        assertThat(health.cpuRatio()).isEqualTo(0.4);
        assertThat(health.memoryRatio()).isEqualTo(0.35);
        assertThat(outcome(evidence().withGeneratorHealth(health))).isEqualTo(SloVerdict.Outcome.PASS);
    }

    @Test void eitherCpuOrMemoryCanReachTheWarningAndOverloadLimits() {
        assertThat(evaluate(ready(5, 399, 10), ready(80, 10, 10)).state()).isEqualTo(GeneratorHealth.State.HEALTHY);
        assertThat(evaluate(ready(5, 400, 10), ready(80, 10, 10)).state()).isEqualTo(GeneratorHealth.State.NEAR_LIMIT);
        assertThat(evaluate(ready(5, 10, 160), ready(80, 10, 10)).state()).isEqualTo(GeneratorHealth.State.NEAR_LIMIT);
        assertThat(evaluate(ready(5, 475, 10), ready(80, 10, 10)).state()).isEqualTo(GeneratorHealth.State.OVERLOADED);
        assertThat(evaluate(ready(5, 10, 190), ready(80, 10, 10)).state()).isEqualTo(GeneratorHealth.State.OVERLOADED);
    }

    @Test void onlyAMeasuredOverloadInvalidatesTheVerdict() {
        var overloaded = evidence().withGeneratorHealth(evaluate(ready(5, 490, 10), ready(80, 490, 10)));
        assertThat(overloaded.generatorSaturated()).isTrue();
        assertThat(outcome(overloaded)).isEqualTo(SloVerdict.Outcome.INSUFFICIENT_DATA);
        var near = evidence().withGeneratorHealth(evaluate(ready(5, 420, 10), ready(80, 420, 10)));
        assertThat(near.generatorSaturated()).isFalse();
        assertThat(outcome(near)).isEqualTo(SloVerdict.Outcome.PASS);
        var unknown = evidence().withGeneratorHealth(evaluate());
        assertThat(unknown.generatorCpuUtilizationRatio()).isNull();
        assertThat(outcome(unknown)).isEqualTo(SloVerdict.Outcome.PASS);
    }

    @Test void missingOrTooFewDistinctReadingsAreUnknown() {
        assertThat(evaluate().state()).isEqualTo(GeneratorHealth.State.UNKNOWN);
        assertThat(evaluate(failed(20, State.MISSING), failed(40, State.UNAVAILABLE), ready(60, 100, 50)).state()).isEqualTo(GeneratorHealth.State.UNKNOWN);
        // Three polls that returned the same scrape are one reading.
        var repeated = ready(30, 100, 50);
        var health = evaluate(repeated, new Sample(START.plusSeconds(38), repeated.metricAt(), "pod-1", 100.0, 50.0, State.READY),
                new Sample(START.plusSeconds(43), repeated.metricAt(), "pod-1", 100.0, 50.0, State.READY));
        assertThat(health.state()).isEqualTo(GeneratorHealth.State.UNKNOWN);
        assertThat(health.readings()).isEqualTo(1);
        assertThat(health.reason()).contains("Only 1 generator usage reading was");
    }

    @Test void deniedPermissionIsUnknownWithAnActionableReason() {
        var health = evaluate(failed(10, State.FORBIDDEN), failed(60, State.FORBIDDEN));
        assertThat(health.state()).isEqualTo(GeneratorHealth.State.UNKNOWN);
        assertThat(health.reason()).contains("Re-apply the worker access file");
        assertThat(outcome(evidence().withGeneratorHealth(health))).isEqualTo(SloVerdict.Outcome.PASS);
    }

    @Test void shortCoverageReplacedPodAndMissingWindowAreUnknown() {
        assertThat(evaluate(ready(5, 100, 50), ready(20, 100, 50)).reason()).contains("less than 40%");
        assertThat(evaluate(ready(5, 100, 50), new Sample(START.plusSeconds(100), START.plusSeconds(99), "pod-2", 100.0, 50.0, State.READY)).reason()).contains("Pod changed");
        assertThat(GeneratorHealthCollector.evaluate(List.of(ready(5, 1, 1), ready(90, 1, 1)), null, END, BOUNDS).state()).isEqualTo(GeneratorHealth.State.UNKNOWN);
        assertThat(GeneratorHealthCollector.evaluate(List.of(ready(5, 1, 1), ready(90, 1, 1)), START, END, null).state()).isEqualTo(GeneratorHealth.State.UNKNOWN);
    }

    @Test void virtualUserLimitNeedsDroppedWorkAndEveryAllowedUserCreated() {
        var health = evaluate(ready(5, 100, 50), ready(80, 100, 50));
        assertThat(health.withVirtualUsers(50L, 50, 30L).vuLimitReached()).isTrue();
        assertThat(health.withVirtualUsers(50L, 50, 0L).vuLimitReached()).isFalse();
        assertThat(health.withVirtualUsers(49L, 50, 30L).vuLimitReached()).isFalse();
        assertThat(health.withVirtualUsers(null, 50, 30L).vuLimitReached()).isNull();
        assertThat(health.withVirtualUsers(50L, 50, 30L).state()).isEqualTo(GeneratorHealth.State.HEALTHY);
    }

    @Test void evidenceSavedBeforeThisChangeStillReadsAndNewEvidenceRoundTrips() throws Exception {
        var json = new ObjectMapper().registerModule(new JavaTimeModule());
        String old = json.writeValueAsString(evidence());
        assertThat(old).doesNotContain("generatorHealth");
        assertThat(json.readValue(old, MeasurementEvidence.class).generatorHealth()).isNull();
        var current = evidence().withGeneratorHealth(evaluate(ready(5, 100, 50), ready(80, 100, 50)).withVirtualUsers(12L, 50, 0L));
        assertThat(json.readValue(json.writeValueAsString(current), MeasurementEvidence.class)).isEqualTo(current);
    }
}
