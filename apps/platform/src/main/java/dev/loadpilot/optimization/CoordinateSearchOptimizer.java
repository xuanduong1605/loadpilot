package dev.loadpilot.optimization;

import dev.loadpilot.optimization.OptimizationModels.*;
import java.util.*;

/**
 * Pure deterministic bounded coordinate-search optimizer for Deployment CPU and replicas.
 *
 * Guarantees:
 * - Generates only unique, strictly in-bounds candidates.
 * - Compares candidates strictly at the identical common required load.
 * - Ranks ONLY verified feasible candidates by total allocated CPU proxy, then fewer replicas,
 *   then lower measured p95 latency, then stable candidate order.
 * - Reports the best tested candidate within budget — never a global optimum or permanent promotion.
 */
public final class CoordinateSearchOptimizer {
    private CoordinateSearchOptimizer() {}

    public static Decision decide(Policy policy, CandidateSpec baseline, List<CandidateObservation> observations, boolean cancelled) {
        if (policy == null) throw new IllegalArgumentException("Optimization policy is required.");
        if (baseline == null) throw new IllegalArgumentException("Baseline candidate is required.");
        List<CandidateObservation> obs = observations == null ? List.of() : List.copyOf(observations);

        List<RankedCandidate> rankedFeasible = rankFeasible(policy, obs);
        RankedCandidate best = rankedFeasible.isEmpty() ? null : rankedFeasible.getFirst();

        if (cancelled) {
            return stop(Conclusion.CANCELLED, best, rankedFeasible, obs.size(),
                    "Optimization cancelled; original workload settings must be restored.");
        }

        if (obs.size() >= policy.maximumCandidates()) {
            return stop(best != null ? Conclusion.BUDGET_EXHAUSTED : Conclusion.NO_FEASIBLE_CANDIDATE,
                    best, rankedFeasible, obs.size(),
                    best != null
                            ? "Candidate budget exhausted (" + obs.size() + "/" + policy.maximumCandidates()
                              + "). Best tested feasible candidate: " + formatSpec(best.observation().spec())
                              + " (" + best.totalAllocatedCpuMillicores() + " mCPU allocated proxy; not a global optimum)."
                            : "Candidate budget exhausted with no feasible candidate meeting SLOs at required load " + policy.requiredLoadRate() + ".");
        }

        // Check stagnation: how many consecutive candidates since the best feasible candidate failed to improve it
        if (best != null) {
            int trialsSinceBest = obs.size() - best.observation().candidateIndex();
            if (trialsSinceBest >= policy.stagnationLimit()) {
                return stop(Conclusion.STAGNATION_REACHED, best, rankedFeasible, obs.size(),
                        "Stagnation limit (" + policy.stagnationLimit() + " non-improving candidates) reached. Best tested candidate: "
                                + formatSpec(best.observation().spec()) + " (" + best.totalAllocatedCpuMillicores() + " mCPU allocated proxy).");
            }
        }

        Set<CandidateSpec> tested = new HashSet<>();
        for (var o : obs) tested.add(o.spec());

        // 1. Evaluate clamped baseline first
        CandidateSpec start = clamp(policy, baseline);
        if (!tested.contains(start)) {
            return propose(start, best, rankedFeasible, obs.size(),
                    "Evaluating baseline configuration " + formatSpec(start) + " at common required load " + policy.requiredLoadRate() + ".");
        }

        // 2. Deterministic bounded coordinate neighborhood generation
        CandidateSpec anchor = best != null ? best.observation().spec() : obs.getLast().spec();
        List<CandidateSpec> neighbors = new ArrayList<>();
        if (best != null) {
            // We already have a feasible configuration: prioritize lower total allocated CPU moves first
            addIfValid(policy, tested, neighbors, anchor.replicas(), anchor.cpuMillicores() - policy.cpuStepMillicores());
            addIfValid(policy, tested, neighbors, anchor.replicas() - policy.replicaStep(), anchor.cpuMillicores());
            addIfValid(policy, tested, neighbors, anchor.replicas() - policy.replicaStep(), anchor.cpuMillicores() + policy.cpuStepMillicores());
            addIfValid(policy, tested, neighbors, anchor.replicas() + policy.replicaStep(), anchor.cpuMillicores() - policy.cpuStepMillicores());
            // Sort candidate moves by lowest allocated CPU proxy first, then fewer replicas
            neighbors.sort(Comparator
                    .comparingInt((CandidateSpec s) -> policy.totalAllocatedCpuMillicores(s))
                    .thenComparingInt(CandidateSpec::replicas)
                    .thenComparingInt(CandidateSpec::cpuMillicores));
        } else {
            // No feasible candidate yet: step upward in CPU or replicas to locate feasibility
            addIfValid(policy, tested, neighbors, anchor.replicas(), anchor.cpuMillicores() + policy.cpuStepMillicores());
            addIfValid(policy, tested, neighbors, anchor.replicas() + policy.replicaStep(), anchor.cpuMillicores());
            addIfValid(policy, tested, neighbors, anchor.replicas() + policy.replicaStep(), anchor.cpuMillicores() + policy.cpuStepMillicores());
            // Also explore full bounded grid upward if local step is saturated
            if (neighbors.isEmpty()) {
                for (int r = policy.minReplicas(); r <= policy.maxReplicas(); r += policy.replicaStep()) {
                    for (int c = policy.minCpuMillicores(); c <= policy.maxCpuMillicores(); c += policy.cpuStepMillicores()) {
                        addIfValid(policy, tested, neighbors, r, c);
                    }
                }
            }
            neighbors.sort(Comparator
                    .comparingInt((CandidateSpec s) -> policy.totalAllocatedCpuMillicores(s))
                    .thenComparingInt(CandidateSpec::replicas)
                    .thenComparingInt(CandidateSpec::cpuMillicores));
        }

        if (neighbors.isEmpty()) {
            return stop(best != null ? Conclusion.BEST_TESTED_FOUND : Conclusion.NO_FEASIBLE_CANDIDATE,
                    best, rankedFeasible, obs.size(),
                    best != null
                            ? "All bounded neighboring candidates evaluated. Best tested feasible candidate: "
                              + formatSpec(best.observation().spec()) + " (" + best.totalAllocatedCpuMillicores() + " mCPU allocated proxy)."
                            : "All bounded candidates evaluated; no configuration satisfied SLOs at required load " + policy.requiredLoadRate() + ".");
        }

        CandidateSpec next = neighbors.getFirst();
        String reason = best != null
                ? "Testing lower-allocation neighbor " + formatSpec(next) + " (" + policy.totalAllocatedCpuMillicores(next) + " mCPU proxy) from best feasible " + formatSpec(anchor) + "."
                : "Stepping capacity upward to " + formatSpec(next) + " (" + policy.totalAllocatedCpuMillicores(next) + " mCPU proxy) to seek feasibility at load " + policy.requiredLoadRate() + ".";
        return propose(next, best, rankedFeasible, obs.size(), reason);
    }

    public static Decision outOfTime(Policy policy, List<CandidateObservation> observations) {
        return early(policy, observations, Conclusion.BUDGET_EXHAUSTED, "The time limit was reached.");
    }

    /** Ends a search that cannot continue. What was measured so far still counts, but it is not a finished search. */
    public static Decision early(Policy policy, List<CandidateObservation> observations, Conclusion conclusion, String reason) {
        var ranked = rankFeasible(policy, observations);
        return stop(conclusion, ranked.isEmpty() ? null : ranked.getFirst(), ranked, observations.size(), reason);
    }

    public static List<RankedCandidate> rankFeasible(Policy policy, List<CandidateObservation> observations) {
        List<CandidateObservation> feasible = observations.stream()
                .filter(o -> o.isFeasible(policy))
                .sorted(Comparator
                        .comparingInt((CandidateObservation o) -> policy.totalAllocatedCpuMillicores(o.spec()))
                        .thenComparingInt(o -> o.spec().replicas())
                        .thenComparing(CandidateObservation::measuredP95LatencyMs, Comparator.nullsLast(Double::compareTo))
                        .thenComparingInt(CandidateObservation::candidateIndex))
                .toList();

        List<RankedCandidate> ranked = new ArrayList<>(feasible.size());
        for (int i = 0; i < feasible.size(); i++) {
            var o = feasible.get(i);
            ranked.add(new RankedCandidate(i + 1, o, policy.totalAllocatedCpuMillicores(o.spec()), true));
        }
        return List.copyOf(ranked);
    }

    private static CandidateSpec clamp(Policy policy, CandidateSpec raw) {
        int r = Math.max(policy.minReplicas(), Math.min(policy.maxReplicas(), raw.replicas()));
        int c = Math.max(policy.minCpuMillicores(), Math.min(policy.maxCpuMillicores(), raw.cpuMillicores()));
        return new CandidateSpec(r, c);
    }

    private static void addIfValid(Policy policy, Set<CandidateSpec> tested, List<CandidateSpec> out, int replicas, int cpu) {
        var candidate = new CandidateSpec(replicas, cpu);
        if (policy.inBounds(candidate) && !tested.contains(candidate) && !out.contains(candidate)) {
            out.add(candidate);
        }
    }

    private static Decision propose(CandidateSpec next, RankedCandidate best, List<RankedCandidate> ranked, int count, String reason) {
        return new Decision(OptimizationModels.ALGORITHM_VERSION, Action.EVALUATE_CANDIDATE, next,
                Conclusion.CONTINUE, best, ranked, count, reason);
    }

    private static Decision stop(Conclusion conclusion, RankedCandidate best, List<RankedCandidate> ranked, int count, String reason) {
        return new Decision(OptimizationModels.ALGORITHM_VERSION, Action.STOP, null,
                conclusion, best, ranked, count, reason);
    }

    private static String formatSpec(CandidateSpec s) {
        return s.replicas() + "x " + s.cpuMillicores() + "mCPU";
    }
}
