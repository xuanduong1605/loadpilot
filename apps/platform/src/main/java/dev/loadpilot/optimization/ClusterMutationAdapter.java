package dev.loadpilot.optimization;

import dev.loadpilot.integrations.ChangeAccess;
import dev.loadpilot.integrations.ChangeAccessVerifier;
import dev.loadpilot.workloads.KubernetesWorkloadAdapter;
import dev.loadpilot.workloads.WorkloadModels.WorkloadPort;
import java.time.Instant;
import java.util.UUID;
import org.springframework.stereotype.Component;

/** Uses the separate change permission of a service. Read-only and worker credentials are never tried. */
@Component
public class ClusterMutationAdapter implements OptimizationService.TargetMutationAdapter {
    private final ChangeAccess access;

    public ClusterMutationAdapter(ChangeAccess access) { this.access = access; }

    @Override public boolean isConfiguredFor(UUID targetId, String namespace, String deployment, String container) {
        return access.usableFor(targetId, namespace, deployment, container);
    }

    @Override public String permissionProblem(UUID targetId) {
        var checked = access.check(targetId);
        return checked.state() == ChangeAccessVerifier.State.READY ? null : checked.message();
    }

    @Override public Instant permissionExpiresAt(UUID targetId) { return access.view(targetId).tokenExpiresAt(); }

    @Override public WorkloadPort openPort(UUID targetId, String namespace, String deployment, String container, String authorizedDeploymentUid) {
        return new KubernetesWorkloadAdapter(access.openClient(targetId, namespace, deployment, container));
    }
}
