package dev.loadpilot;

import dev.loadpilot.optimization.FullGrid;
import dev.loadpilot.optimization.OptimizationModels.*;
import dev.loadpilot.workloads.WorkloadModels.CpuPolicy;
import java.util.*;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;

class FullGridTest {
    private static final Policy POLICY = new Policy(250, 700, 250, 1, 3, 2, 50, CpuPolicy.COUPLED_REQUEST_AND_LIMIT, SidecarAccounting.TARGET_CONTAINER_ONLY, 0,
            Objective.MIN_TOTAL_ALLOCATED_CPU_MILLICORES, TieBreakOrder.FEWER_REPLICAS_THEN_LOWER_P95_THEN_STABLE_ID, 4, 1);

    @Test
    void listsOnlySetupsInsideTheBoundsFromTheLowestTotalCpu() {
        assertThat(FullGrid.setups(POLICY)).containsExactly(new CandidateSpec(1, 250), new CandidateSpec(1, 500), new CandidateSpec(3, 250), new CandidateSpec(3, 500));
        assertThat(POLICY.setups()).isEqualTo(4);
    }

    @Test
    void aPassNeverEndsTheGridEarly() {
        var decision = FullGrid.decide(POLICY, List.of(seen(1, 1, 250, CandidateVerdict.PASS)));
        assertThat(decision.action()).isEqualTo(Action.EVALUATE_CANDIDATE);
        assertThat(decision.nextCandidate()).isEqualTo(new CandidateSpec(1, 500));
    }

    @Test
    void saysWhenACheaperSetupHadNoValidResult() {
        var certain = FullGrid.decide(POLICY, List.of(seen(1, 1, 250, CandidateVerdict.FAIL), seen(2, 1, 500, CandidateVerdict.PASS),
                seen(3, 3, 250, CandidateVerdict.INSUFFICIENT_DATA), seen(4, 3, 500, CandidateVerdict.PASS)));
        assertThat(certain.conclusion()).isEqualTo(Conclusion.BEST_TESTED_FOUND);
        assertThat(certain.bestTested().observation().spec()).isEqualTo(new CandidateSpec(1, 500));
        assertThat(certain.reason()).doesNotContain("not certain");
        var uncertain = FullGrid.decide(POLICY, List.of(seen(1, 1, 250, CandidateVerdict.ROLLOUT_FAILED), seen(2, 1, 500, CandidateVerdict.PASS),
                seen(3, 3, 250, CandidateVerdict.PASS), seen(4, 3, 500, CandidateVerdict.PASS)));
        assertThat(uncertain.reason()).contains("1 cheaper had no valid result");
        var none = FullGrid.decide(POLICY, FullGrid.setups(POLICY).stream().map(s -> seen(1, s.replicas(), s.cpuMillicores(), CandidateVerdict.FAIL)).toList());
        assertThat(none.conclusion()).isEqualTo(Conclusion.NO_FEASIBLE_CANDIDATE);
    }

    private static CandidateObservation seen(int index, int replicas, int cpu, CandidateVerdict verdict) {
        return new CandidateObservation(index, new CandidateSpec(replicas, cpu), 50, verdict != CandidateVerdict.ROLLOUT_FAILED, verdict, 100.0, 0.0, null, "grid", null);
    }
}
