package dev.loadpilot.optimization;

import dev.loadpilot.optimization.OptimizationModels.*;
import java.util.*;

/** Tests every setup in the bounds, from the lowest total CPU up. It shows what the search could have found. */
public final class FullGrid {
    public static final int MAXIMUM_SETUPS = 12;

    private FullGrid() {}

    public static List<CandidateSpec> setups(Policy policy) {
        var all = new ArrayList<CandidateSpec>();
        for (int replicas = policy.minReplicas(); replicas <= policy.maxReplicas(); replicas += policy.replicaStep())
            for (int cpu = policy.minCpuMillicores(); cpu <= policy.maxCpuMillicores(); cpu += policy.cpuStepMillicores())
                all.add(new CandidateSpec(replicas, cpu));
        all.sort(Comparator.comparingInt(policy::totalAllocatedCpuMillicores).thenComparingInt(CandidateSpec::replicas));
        return List.copyOf(all);
    }

    public static Decision decide(Policy policy, List<CandidateObservation> observations) {
        var all = setups(policy);
        var tested = observations.stream().map(CandidateObservation::spec).toList();
        var ranked = CoordinateSearchOptimizer.rankFeasible(policy, observations);
        var best = ranked.isEmpty() ? null : ranked.getFirst();
        for (var setup : all) {
            if (tested.contains(setup)) continue;
            return new Decision(Method.FULL_GRID.version(), Action.EVALUATE_CANDIDATE, setup, Conclusion.CONTINUE, best, ranked, observations.size(),
                    "Grid setup " + (observations.size() + 1) + " of " + all.size() + ".");
        }
        // A cheaper setup without a valid result could have been the best one, so say so.
        long unknown = observations.stream()
                .filter(o -> o.verdict() == CandidateVerdict.INSUFFICIENT_DATA || o.verdict() == CandidateVerdict.ROLLOUT_FAILED)
                .filter(o -> best == null || policy.totalAllocatedCpuMillicores(o.spec()) < best.totalAllocatedCpuMillicores()).count();
        String reason = "All " + all.size() + " setups were tried. "
                + (best == null ? "None met the goals at load " + policy.requiredLoadRate() + "."
                        : "The lowest total CPU that passed is " + best.totalAllocatedCpuMillicores() + " mCPU.")
                + (unknown == 0 ? "" : " " + unknown + (best == null ? "" : " cheaper") + " had no valid result, so the best setup is not certain.");
        return new Decision(Method.FULL_GRID.version(), Action.STOP, null, best == null ? Conclusion.NO_FEASIBLE_CANDIDATE : Conclusion.BEST_TESTED_FOUND,
                best, ranked, observations.size(), reason);
    }
}
