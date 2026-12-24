package dev.loadpilot.optimization;

import dev.loadpilot.workloads.WorkloadModels;
import java.util.List;
import java.util.UUID;

/** Pure domain models for bounded CPU/replica optimization at a common required load. */
public final class OptimizationModels {
    public static final String ALGORITHM_VERSION = "optimizer-coordinate-v1";

    public enum Method {
        SEARCH(ALGORITHM_VERSION), FULL_GRID("optimizer-grid-v1");

        private final String version;
        Method(String version) { this.version = version; }
        public String version() { return version; }
    }

    private OptimizationModels() {}

    public enum SidecarAccounting { TARGET_CONTAINER_ONLY, INCLUDE_FIXED_SIDECARS }

    public enum Objective { MIN_TOTAL_ALLOCATED_CPU_MILLICORES }

    public enum TieBreakOrder { FEWER_REPLICAS_THEN_LOWER_P95_THEN_STABLE_ID }

    public enum CandidateVerdict { PASS, FAIL, INSUFFICIENT_DATA, ROLLOUT_FAILED }

    public enum Action { EVALUATE_CANDIDATE, STOP }

    public enum Conclusion {
        CONTINUE,
        BEST_TESTED_FOUND,
        NO_FEASIBLE_CANDIDATE,
        STAGNATION_REACHED,
        BUDGET_EXHAUSTED,
        CANCELLED,
        INTERRUPTED
    }

    public enum Phase { PREPARING, CHANGING, MEASURING, RESTORING, FINISHED }

    public record Policy(
            int minCpuMillicores,
            int maxCpuMillicores,
            int cpuStepMillicores,
            int minReplicas,
            int maxReplicas,
            int replicaStep,
            int requiredLoadRate,
            WorkloadModels.CpuPolicy cpuPolicy,
            SidecarAccounting sidecarAccounting,
            int fixedSidecarCpuMillicores,
            Objective objective,
            TieBreakOrder tieBreakOrder,
            int maximumCandidates,
            int stagnationLimit
    ) {
        public Policy {
            if (minCpuMillicores < WorkloadModels.MIN_CPU_MILLICORES || maxCpuMillicores > WorkloadModels.MAX_CPU_MILLICORES
                    || minCpuMillicores > maxCpuMillicores) {
                throw new IllegalArgumentException("CPU bounds must satisfy 50 <= min <= max <= 16000 mCPU.");
            }
            if (cpuStepMillicores < 50 || cpuStepMillicores > 4000) {
                throw new IllegalArgumentException("CPU step must be in [50, 4000] mCPU.");
            }
            if (minReplicas < WorkloadModels.MIN_REPLICAS || maxReplicas > WorkloadModels.MAX_REPLICAS
                    || minReplicas > maxReplicas) {
                throw new IllegalArgumentException("Replica bounds must satisfy 1 <= min <= max <= 50.");
            }
            if (replicaStep < 1 || replicaStep > 10) {
                throw new IllegalArgumentException("Replica step must be in [1, 10].");
            }
            if (requiredLoadRate < 1 || requiredLoadRate > 10000) {
                throw new IllegalArgumentException("Common required load rate must be in [1, 10000].");
            }
            if (cpuPolicy == null) throw new IllegalArgumentException("Explicit CPU policy is required.");
            if (sidecarAccounting == null) throw new IllegalArgumentException("Explicit sidecar accounting is required.");
            if (fixedSidecarCpuMillicores < 0 || fixedSidecarCpuMillicores > 4000) {
                throw new IllegalArgumentException("Fixed sidecar CPU must be in [0, 4000] mCPU.");
            }
            if (sidecarAccounting == SidecarAccounting.TARGET_CONTAINER_ONLY && fixedSidecarCpuMillicores != 0) {
                throw new IllegalArgumentException("fixedSidecarCpuMillicores must be 0 when sidecarAccounting is TARGET_CONTAINER_ONLY.");
            }
            if (objective == null) throw new IllegalArgumentException("Objective is required.");
            if (tieBreakOrder == null) throw new IllegalArgumentException("Tie-break order is required.");
            if (maximumCandidates < 1 || maximumCandidates > 30) {
                throw new IllegalArgumentException("maximumCandidates must be in [1, 30].");
            }
            if (stagnationLimit < 1 || stagnationLimit > 10) {
                throw new IllegalArgumentException("stagnationLimit must be in [1, 10].");
            }
        }

        public int totalAllocatedCpuMillicores(CandidateSpec spec) {
            int perReplica = spec.cpuMillicores() + (sidecarAccounting == SidecarAccounting.INCLUDE_FIXED_SIDECARS ? fixedSidecarCpuMillicores : 0);
            return Math.multiplyExact(spec.replicas(), perReplica);
        }

        Policy withMaximumCandidates(int candidates) {
            return new Policy(minCpuMillicores, maxCpuMillicores, cpuStepMillicores, minReplicas, maxReplicas, replicaStep, requiredLoadRate,
                    cpuPolicy, sidecarAccounting, fixedSidecarCpuMillicores, objective, tieBreakOrder, candidates, stagnationLimit);
        }

        /** How many different setups the bounds allow. */
        public int setups() {
            return ((maxCpuMillicores - minCpuMillicores) / cpuStepMillicores + 1) * ((maxReplicas - minReplicas) / replicaStep + 1);
        }

        public boolean inBounds(CandidateSpec spec) {
            return spec != null
                    && spec.cpuMillicores() >= minCpuMillicores && spec.cpuMillicores() <= maxCpuMillicores
                    && spec.replicas() >= minReplicas && spec.replicas() <= maxReplicas;
        }
    }

    public record CandidateSpec(int replicas, int cpuMillicores) {}

    public record CandidateObservation(
            int candidateIndex,
            CandidateSpec spec,
            int testedLoadRate,
            boolean rolloutSucceeded,
            CandidateVerdict verdict,
            Double measuredP95LatencyMs,
            Double measuredErrorRatio,
            UUID evidenceId,
            String selectionReason,
            String note
    ) {
        /**
         * Feasibility strictly requires valid SLO PASS at the exact common required load
         * after a verified rollout. Invalid, rollout-failed, or mismatched-load results never qualify.
         */
        public boolean isFeasible(Policy policy) {
            return rolloutSucceeded
                    && verdict == CandidateVerdict.PASS
                    && testedLoadRate == policy.requiredLoadRate();
        }
    }

    public record RankedCandidate(
            int rank,
            CandidateObservation observation,
            int totalAllocatedCpuMillicores,
            boolean feasible
    ) {}

    public record Decision(
            String algorithmVersion,
            Action action,
            CandidateSpec nextCandidate,
            Conclusion conclusion,
            RankedCandidate bestTested,
            List<RankedCandidate> rankedFeasible,
            int evaluatedCount,
            String reason
    ) {}
}
