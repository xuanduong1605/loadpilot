package dev.loadpilot;

import dev.loadpilot.optimization.CoordinateSearchOptimizer;
import dev.loadpilot.optimization.OptimizationModels.*;
import dev.loadpilot.workloads.WorkloadModels;
import java.util.*;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;

class CoordinateSearchOptimizerTest {
    private static Policy defaultPolicy() {
        return new Policy(
                250, 1000, 250,
                1, 4, 1,
                50,
                WorkloadModels.CpuPolicy.COUPLED_REQUEST_AND_LIMIT,
                SidecarAccounting.TARGET_CONTAINER_ONLY,
                0,
                Objective.MIN_TOTAL_ALLOCATED_CPU_MILLICORES,
                TieBreakOrder.FEWER_REPLICAS_THEN_LOWER_P95_THEN_STABLE_ID,
                8, 3);
    }

    @Test
    void ranksFeasibleCandidatesByAllocatedCpuThenFewerReplicasThenLowerP95() {
        var policy = defaultPolicy();
        var obs = List.of(
                // 2x 500 = 1000 mCPU, p95 140ms (PASS at 50)
                new CandidateObservation(1, new CandidateSpec(2, 500), 50, true, CandidateVerdict.PASS, 140.0, 0.001, UUID.randomUUID(), "baseline", "ok"),
                // 1x 1000 = 1000 mCPU, p95 160ms (PASS at 50) -> ties allocated CPU (1000), wins tie-break (fewer replicas: 1 < 2)!
                new CandidateObservation(2, new CandidateSpec(1, 1000), 50, true, CandidateVerdict.PASS, 160.0, 0.001, UUID.randomUUID(), "tie", "ok"),
                // 1x 750 = 750 mCPU, p95 180ms (PASS at 50) -> wins lowest allocated CPU (750)!
                new CandidateObservation(3, new CandidateSpec(1, 750), 50, true, CandidateVerdict.PASS, 180.0, 0.002, UUID.randomUUID(), "best", "ok"),
                // 1x 500 = 500 mCPU, PASS at WRONG load (30 != 50) -> NOT feasible!
                new CandidateObservation(4, new CandidateSpec(1, 500), 30, true, CandidateVerdict.PASS, 90.0, 0.0, UUID.randomUUID(), "wrong-load", "incomparable"),
                // 1x 250 = 250 mCPU, INSUFFICIENT_DATA -> NOT feasible!
                new CandidateObservation(5, new CandidateSpec(1, 250), 50, true, CandidateVerdict.INSUFFICIENT_DATA, 50.0, 0.0, UUID.randomUUID(), "invalid", "stale"),
                // 1x 500 = 500 mCPU, ROLLOUT_FAILED -> NOT feasible!
                new CandidateObservation(6, new CandidateSpec(1, 500), 50, false, CandidateVerdict.ROLLOUT_FAILED, null, null, null, "rollout-fail", "unready")
        );

        var ranked = CoordinateSearchOptimizer.rankFeasible(policy, obs);
        assertThat(ranked).hasSize(3);
        assertThat(ranked.get(0).observation().spec()).isEqualTo(new CandidateSpec(1, 750));
        assertThat(ranked.get(0).totalAllocatedCpuMillicores()).isEqualTo(750);
        assertThat(ranked.get(1).observation().spec()).isEqualTo(new CandidateSpec(1, 1000)); // fewer replicas beats 2x500
        assertThat(ranked.get(2).observation().spec()).isEqualTo(new CandidateSpec(2, 500));
    }

    @Test
    void exploresUniqueBoundedNeighborsAndStopsOnStagnationOrBudget() {
        var policy = defaultPolicy();
        var baseline = new CandidateSpec(2, 750); // 1500 mCPU
        List<CandidateObservation> history = new ArrayList<>();
        Set<CandidateSpec> seen = new HashSet<>();

        for (int i = 1; i <= 10; i++) {
            var decision = CoordinateSearchOptimizer.decide(policy, baseline, history, false);
            if (decision.action() == Action.STOP) break;
            var next = decision.nextCandidate();
            assertThat(policy.inBounds(next)).isTrue();
            assertThat(seen.add(next)).as("no duplicate candidate").isTrue();
            // Feasible iff total CPU >= 1000 mCPU
            int total = policy.totalAllocatedCpuMillicores(next);
            CandidateVerdict verdict = total >= 1000 ? CandidateVerdict.PASS : CandidateVerdict.FAIL;
            history.add(new CandidateObservation(i, next, 50, true, verdict, total >= 1000 ? 150.0 : 500.0, 0.001, UUID.randomUUID(), decision.reason(), null));
        }

        var finalDecision = CoordinateSearchOptimizer.decide(policy, baseline, history, false);
        assertThat(finalDecision.action()).isEqualTo(Action.STOP);
        assertThat(finalDecision.bestTested()).isNotNull();
        assertThat(finalDecision.bestTested().totalAllocatedCpuMillicores()).isEqualTo(1000);
    }

    @Test
    void sidecarAccountingIncludedInAllocatedCpuProxyAndRejectsInconsistentConfig() {
        assertThatThrownBy(() -> new Policy(
                250, 1000, 250, 1, 4, 1, 50,
                WorkloadModels.CpuPolicy.COUPLED_REQUEST_AND_LIMIT,
                SidecarAccounting.TARGET_CONTAINER_ONLY, 100,
                Objective.MIN_TOTAL_ALLOCATED_CPU_MILLICORES,
                TieBreakOrder.FEWER_REPLICAS_THEN_LOWER_P95_THEN_STABLE_ID, 5, 2))
                .isInstanceOf(IllegalArgumentException.class);

        var withSidecar = new Policy(
                250, 1000, 250, 1, 4, 1, 50,
                WorkloadModels.CpuPolicy.COUPLED_REQUEST_AND_LIMIT,
                SidecarAccounting.INCLUDE_FIXED_SIDECARS, 100,
                Objective.MIN_TOTAL_ALLOCATED_CPU_MILLICORES,
                TieBreakOrder.FEWER_REPLICAS_THEN_LOWER_P95_THEN_STABLE_ID, 5, 2);
        // 2 replicas * (500 + 100 sidecar) = 1200 mCPU
        assertThat(withSidecar.totalAllocatedCpuMillicores(new CandidateSpec(2, 500))).isEqualTo(1200);
    }
}
