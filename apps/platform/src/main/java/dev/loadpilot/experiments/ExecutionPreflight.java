package dev.loadpilot.experiments;

import dev.loadpilot.integrations.k6.*;
import java.util.UUID;
import org.springframework.stereotype.Service;

/** Destination gate around plan preparation. This does not certify the runtime or submit a worker. */
@Service
public class ExecutionPreflight {
    public record Candidate(K6JobPlan.PinnedTarget destination,K6PlanEnvelope.Prepared plan) {}
    private final RunIntents runs;
    private final ExperimentSnapshots.Store snapshots;
    private final ExecutionPlans plans;
    private final ExecutionDestinationPolicy destinations;
    private final ExecutionRuntimePolicy runtime;
    private final ExecutionClusterClients clusters;
    private final ExecutionSourcePolicy source;
    public ExecutionPreflight(RunIntents runs,ExperimentSnapshots.Store snapshots,ExecutionPlans plans,ExecutionDestinationPolicy destinations,ExecutionRuntimePolicy runtime,ExecutionClusterClients clusters,ExecutionSourcePolicy source) {
        this.runs=runs;this.snapshots=snapshots;this.plans=plans;this.destinations=destinations;this.runtime=runtime;this.clusters=clusters;this.source=source;
    }
    private record Context(K6JobPlan.Policy runtime, ExecutionClusterClients.Binding binding, K6JobPlan.PinnedTarget pin) {}

    private Context resolve(UUID runId, K6JobPlan.PinnedTarget expectedPin) {
        var runtimePolicy = runtime.current();
        var run = runs.get(runId);
        var inputs = snapshots.get(run.snapshotId()).inputs();
        source.verify(inputs);
        var binding = clusters.binding(run.targetId(), runtimePolicy.namespace());
        K6JobPlan.PinnedTarget pin;
        if (expectedPin == null) {
            pin = destinations.pin(inputs.target().baseUrl());
        } else {
            destinations.verifyPin(inputs.target().baseUrl(), expectedPin); // DNS runs outside plan-store transactions.
            pin = expectedPin;
        }
        return new Context(runtimePolicy, binding, pin);
    }

    public Candidate prepare(UUID runId) {
        var ctx = resolve(runId, null);
        return new Candidate(ctx.pin(), plans.preview(runId, ctx.runtime(), ctx.pin(), ctx.binding()));
    }
    public ExecutionPlans.Saved persist(UUID runId,String expectedHash,K6JobPlan.PinnedTarget pin,String actor) {
        var ctx = resolve(runId, pin);
        return plans.persist(runId, expectedHash, ctx.runtime(), ctx.pin(), ctx.binding(), actor);
    }
    public ExecutionPlans.Saved verifySaved(UUID runId,String expectedHash,K6JobPlan.PinnedTarget pin) {
        var ctx = resolve(runId, pin);
        return plans.verifyCurrent(runId, expectedHash, ctx.runtime(), ctx.pin(), ctx.binding());
    }
    public ExecutionPlans.Saved verifyPrepared(UUID runId,String expectedHash,K6JobPlan.PinnedTarget pin) {
        var ctx = resolve(runId, pin);
        return plans.verifyPrepared(runId, expectedHash, ctx.runtime(), ctx.pin(), ctx.binding());
    }
}
