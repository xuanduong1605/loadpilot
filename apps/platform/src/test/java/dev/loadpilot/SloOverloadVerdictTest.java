package dev.loadpilot;

import dev.loadpilot.experiments.SloPolicy;
import dev.loadpilot.measurements.*;
import dev.loadpilot.measurements.GeneratorHealth.State;
import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.*;
import static org.assertj.core.api.Assertions.*;

/** Rule R2: who is to blame when the requested load was not delivered. */
class SloOverloadVerdictTest {
    private static final SloPolicy.ResourceCondition CPU = new SloPolicy.ResourceCondition(SloPolicy.ResourceMetric.CPU_USAGE_MILLICORES, 500.0,
            SloPolicy.ResourceScope.SELECTED_CONTAINER_ALL_DEPLOYMENT_PODS,
            SloPolicy.ResourceAggregation.MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW, SloPolicy.ResourceOperator.LE);

    /** What the run saw; defaults describe a service within its limits at 60 of 100 requested iterations/s. */
    private static final class Case {
        State generator = State.HEALTHY; Boolean vuLimit = true; boolean saturatedFlag;
        double p95 = 100, achieved = 60, coverage = 1; long failed = 0, dropped = 4800;
        Double minimumThroughput; Double cpu; boolean cpuRequired; boolean noHealth;
        Case with(java.util.function.Consumer<Case> change) { change.accept(this); return this; }

        SloVerdict.Evaluation evaluate() {
            var start = Instant.parse("2026-12-23T10:00:00Z");
            long total = Math.round(achieved * 120);
            var evidence = new MeasurementEvidence(new UUID(1, 1), new UUID(1, 2), new UUID(1, 3), new UUID(1, 4), "k6", "WINDOW",
                    start, start.plusSeconds(120), start.plusSeconds(121), true, 120.0, coverage, 1L, 100.0, "iterations/s", achieved,
                    total, failed, total, dropped, saturatedFlag, null, null, p95 * 0.8, p95, p95 * 1.5,
                    cpu, cpu == null ? null : 64.0, cpu == null ? null : "pods", cpu != null, cpu != null);
            if (!noHealth) {
                double ratio = switch (generator) { case HEALTHY -> 0.3; case NEAR_LIMIT -> 0.85; default -> 0.97; };
                evidence = evidence.withGeneratorHealth(generator == State.UNKNOWN ? GeneratorHealth.unknown("Not measured.")
                        : new GeneratorHealth(generator, 500 * ratio, 500.0, 50.0, 256.0, 6, 50L, 50, vuLimit, "peak"));
            }
            return SloEvaluator.evaluate(new SloPolicy(SloPolicy.Percentile.P95, 250, 0.01,
                    SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR,
                    minimumThroughput == null ? null : SloPolicy.ThroughputKind.TOTAL, minimumThroughput,
                    minimumThroughput == null ? null : SloPolicy.ThroughputOperator.GE, cpuRequired ? List.of(CPU) : List.of()), evidence);
        }
    }

    @ParameterizedTest
    @CsvSource({
            "HEALTHY,true,FAIL", "NEAR_LIMIT,true,FAIL", "OVERLOADED,true,INSUFFICIENT_DATA", "UNKNOWN,true,INSUFFICIENT_DATA",
            "HEALTHY,false,INSUFFICIENT_DATA", "NEAR_LIMIT,false,INSUFFICIENT_DATA", "OVERLOADED,false,INSUFFICIENT_DATA", "UNKNOWN,false,INSUFFICIENT_DATA"})
    void everyRowOfTheRule(State generator, boolean breaksLatency, SloVerdict.Outcome expected) {
        var result = new Case().with(c -> { c.generator = generator; if (breaksLatency) c.p95 = 900; }).evaluate();
        assertThat(result.outcome()).isEqualTo(expected);
        assertThat(result.algorithmVersion()).isEqualTo("slo-eval-v2");
        assertThat(result.validity().valid()).isEqualTo(expected == SloVerdict.Outcome.FAIL);
        assertThat(result.validity().generatorSaturated()).isEqualTo(generator == State.OVERLOADED);
    }

    @Test void droppedIterationsAndLowDeliveryEachTriggerTheRule() {
        assertThat(new Case().with(c -> { c.p95 = 900; c.dropped = 0; }).evaluate().summary()).contains("Achieved load was 60.0%", "the service is the limit");
        assertThat(new Case().with(c -> { c.p95 = 900; c.achieved = 90; c.dropped = 1200; }).evaluate().summary()).contains("dropped 10.0%", "the service is the limit");
    }

    @Test void errorAndResourceBreachesCountButThroughputAloneDoesNot() {
        assertThat(new Case().with(c -> c.failed = 400).evaluate().outcome()).isEqualTo(SloVerdict.Outcome.FAIL);
        assertThat(new Case().with(c -> { c.cpuRequired = true; c.cpu = 700.0; }).evaluate().outcome()).isEqualTo(SloVerdict.Outcome.FAIL);
        assertThat(new Case().with(c -> c.minimumThroughput = 95.0).evaluate().outcome()).isEqualTo(SloVerdict.Outcome.INSUFFICIENT_DATA);
        assertThat(new Case().with(c -> { c.minimumThroughput = 95.0; c.p95 = 900; }).evaluate().outcome()).isEqualTo(SloVerdict.Outcome.FAIL);
        // With full delivery a throughput minimum works as before.
        assertThat(new Case().with(c -> { c.minimumThroughput = 120.0; c.achieved = 100; c.dropped = 0; }).evaluate().outcome()).isEqualTo(SloVerdict.Outcome.FAIL);
    }

    @Test void otherValidityProblemsComeFirst() {
        assertThat(new Case().with(c -> { c.p95 = 900; c.coverage = 0.5; }).evaluate().outcome()).isEqualTo(SloVerdict.Outcome.INSUFFICIENT_DATA);
        assertThat(new Case().with(c -> { c.p95 = 900; c.cpuRequired = true; }).evaluate().outcome()).isEqualTo(SloVerdict.Outcome.INSUFFICIENT_DATA);
        assertThat(new Case().with(c -> { c.p95 = 900; c.saturatedFlag = true; }).evaluate().outcome()).isEqualTo(SloVerdict.Outcome.INSUFFICIENT_DATA);
        assertThat(new Case().with(c -> { c.p95 = 900; c.noHealth = true; }).evaluate().outcome()).isEqualTo(SloVerdict.Outcome.INSUFFICIENT_DATA);
    }

    @Test void inconclusiveResultsSayWhatToDo() {
        assertThat(new Case().evaluate().summary()).contains("raise the maximum virtual users");
        assertThat(new Case().with(c -> c.vuLimit = false).evaluate().summary()).contains("check the maximum virtual users");
        assertThat(new Case().with(c -> { c.generator = State.UNKNOWN; c.p95 = 900; }).evaluate().summary()).contains("Generator health is unknown");
    }

    @Test void fullDeliveryWithUnknownGeneratorIsJudgedNormally() {
        assertThat(new Case().with(c -> { c.generator = State.UNKNOWN; c.achieved = 100; c.dropped = 0; }).evaluate().outcome()).isEqualTo(SloVerdict.Outcome.PASS);
        assertThat(new Case().with(c -> { c.generator = State.UNKNOWN; c.achieved = 100; c.dropped = 0; c.p95 = 900; }).evaluate().outcome()).isEqualTo(SloVerdict.Outcome.FAIL);
    }
}
