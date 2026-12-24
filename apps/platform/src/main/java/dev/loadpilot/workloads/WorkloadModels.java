package dev.loadpilot.workloads;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/** Pure domain models and bounded policy for narrow Deployment/container CPU & replica control. */
public final class WorkloadModels {
    public static final int MIN_CPU_MILLICORES = 50;
    public static final int MAX_CPU_MILLICORES = 16000;
    public static final int MIN_REPLICAS = 1;
    public static final int MAX_REPLICAS = 50;

    private WorkloadModels() {}

    public enum CpuPolicy { COUPLED_REQUEST_AND_LIMIT }

    public enum LeaseStatus { ACTIVE, RECOVERY_LOCKED, RELEASED }

    public enum MutationState { SNAPSHOTTED, APPLYING, APPLIED, ROLLOUT_FAILED, STOPPED, DRIFT_DETECTED }

    public enum RestorationState { NOT_REQUIRED, PENDING, RUNNING, RESTORED, FAILED, DRIFT_DETECTED }

    public enum OperationKind { PATCH_CANDIDATE, RESTORE_ORIGINAL }

    public enum OperationStatus { PENDING, APPLIED, VERIFIED, FAILED, DRIFT_DETECTED }

    public record WorkloadScope(String namespace, String deployment, String container) {}

    public record ControlledFields(int replicas, int cpuRequestMillicores, int cpuLimitMillicores) {
        public void validateBounds() {
            if (replicas < MIN_REPLICAS || replicas > MAX_REPLICAS)
                throw new IllegalArgumentException("Replicas must be within [" + MIN_REPLICAS + ", " + MAX_REPLICAS + "].");
            if (cpuRequestMillicores < MIN_CPU_MILLICORES || cpuRequestMillicores > MAX_CPU_MILLICORES)
                throw new IllegalArgumentException("CPU request must be within [" + MIN_CPU_MILLICORES + ", " + MAX_CPU_MILLICORES + "] mCPU.");
            if (cpuLimitMillicores < cpuRequestMillicores || cpuLimitMillicores > MAX_CPU_MILLICORES)
                throw new IllegalArgumentException("CPU limit must be >= request and <= " + MAX_CPU_MILLICORES + " mCPU.");
        }

        public static ControlledFields coupled(int replicas, int cpuMillicores) {
            var fields = new ControlledFields(replicas, cpuMillicores, cpuMillicores);
            fields.validateBounds();
            return fields;
        }
    }

    public record WorkloadState(
            String uid,
            String resourceVersion,
            long generation,
            long observedGeneration,
            ControlledFields controlled,
            String memoryRequest,
            String memoryLimit,
            int updatedReplicas,
            int readyReplicas,
            int availableReplicas,
            int totalReplicas,
            boolean hpaManaged,
            List<String> gitOpsMarkers,
            Map<String, String> unrelatedAnnotations
    ) {
        public boolean rolloutReady(ControlledFields expected) {
            return expected != null
                    && controlled != null
                    && controlled.equals(expected)
                    && observedGeneration >= generation
                    && updatedReplicas == expected.replicas()
                    && readyReplicas == expected.replicas()
                    && availableReplicas == expected.replicas()
                    && totalReplicas == expected.replicas(); // An old pod may still serve while the new ones start.
        }
    }

    public record PatchReceipt(String uid, String newResourceVersion, long newGeneration) {}

    public static List<String> detectExternalConflicts(WorkloadState state) {
        if (state == null) return List.of("Workload state is unavailable.");
        var conflicts = new ArrayList<String>();
        if (state.uid() == null || state.uid().isBlank()) conflicts.add("Workload UID is missing.");
        if (state.hpaManaged()) conflicts.add("HorizontalPodAutoscaler targets this Deployment; disable or exclude HPA before mutation.");
        if (state.gitOpsMarkers() != null && !state.gitOpsMarkers().isEmpty()) {
            conflicts.add("GitOps controller markers detected (" + String.join(", ", state.gitOpsMarkers()) + "); mutation refused to prevent drift loops.");
        }
        return List.copyOf(conflicts);
    }

    /**
     * Port for reading, narrowly patching, and verifying rollout of a single Deployment/container.
     * Implementations must NEVER modify memory, unrelated containers, labels, or annotations.
     */
    public interface WorkloadPort extends AutoCloseable {
        WorkloadState inspect(WorkloadScope scope);
        PatchReceipt patchControlledFields(WorkloadScope scope, String expectedUid, ControlledFields desired);
        @Override default void close() {}
    }
}
