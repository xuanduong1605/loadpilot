package dev.loadpilot;

import dev.loadpilot.workloads.WorkloadControlService;
import dev.loadpilot.workloads.WorkloadModels.*;
import java.time.Duration;
import java.util.UUID;

/** Runs a change or restore to its final answer at once, without waiting for a slow rollout. */
final class WorkloadSteps {
    static final Duration NO_PATIENCE = Duration.ofSeconds(-1);

    private WorkloadSteps() {}

    static WorkloadControlService.SessionView apply(WorkloadControlService workloads, UUID id, long fencing, ControlledFields fields, WorkloadPort port, String actor) {
        workloads.beginCandidate(id, fencing, fields, port, actor);
        return workloads.confirmCandidate(id, fencing, port, actor, NO_PATIENCE);
    }

    static WorkloadControlService.SessionView restore(WorkloadControlService workloads, UUID id, long fencing, WorkloadPort port, String actor) {
        return workloads.restore(id, fencing, port, actor, NO_PATIENCE);
    }
}
