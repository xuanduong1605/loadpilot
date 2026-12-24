package dev.loadpilot.optimization;

import dev.loadpilot.experiments.*;
import dev.loadpilot.measurements.MeasurementService;
import dev.loadpilot.measurements.SloVerdict;
import java.util.UUID;
import org.springframework.stereotype.Component;

@Component
public class ProtectedTrialRuns implements TrialRuns {
    private final RunStarts starts;
    private final RunIntents runs;
    private final ExperimentSnapshots.Store snapshots;
    private final MeasurementService measurements;
    private final RuntimeVerificationService verification;

    public ProtectedTrialRuns(RunStarts starts, RunIntents runs, ExperimentSnapshots.Store snapshots,
                              MeasurementService measurements, RuntimeVerificationService verification) {
        this.starts = starts; this.runs = runs; this.snapshots = snapshots; this.measurements = measurements; this.verification = verification;
    }

    @Override public void requireReady(UUID snapshotId, String actor) {
        var ready = starts.readiness(snapshotId, true);
        switch (ready.gate()) {
            case READY -> { }
            case RUNTIME_EVIDENCE_MISSING -> { verify(snapshotId, actor); throw new NotYet(ready.message()); }
            case WORKER_CONNECTION_NOT_READY -> throw new NotYet(ready.message());
            default -> throw new ExperimentDrafts.Problem(409, ready.message());
        }
    }

    @Override public UUID start(UUID snapshotId, UUID requestKey, String label, String actor) {
        try {
            return starts.request(new RunIntents.Start(snapshotId, requestKey, snapshots.get(snapshotId).sha256(), true, true, null, label), actor).id();
        } catch (RunStarts.Unavailable blocked) {
            if (blocked.gate() == RunStarts.Gate.RUNTIME_EVIDENCE_MISSING) verify(snapshotId, actor);
            throw new NotYet(blocked.getMessage());
        } catch (ExperimentDrafts.Problem busy) {
            throw new NotYet(busy.getMessage()); // For example, the previous run is still being cleaned up.
        }
    }

    @Override public Result result(UUID runId) {
        var run = runs.get(runId);
        if (!run.status().terminal()) return null;
        var saved = measurements.find(runId);
        if (saved != null) {
            var evaluation = saved.evaluation();
            return new Result(saved.outcome(), evaluation.selectedLatencyMs(), evaluation.errorRatio(), saved.evidence().achievedLoadRate(), evaluation.summary());
        }
        if (run.status() == RunLifecycle.Status.COMPLETED && "EVALUATING".equals(run.verdict())) throw new NotYet("Waiting for the measurements of the finished test.");
        return new Result(SloVerdict.Outcome.INSUFFICIENT_DATA, null, null, null, "The test ended as " + run.status().name().toLowerCase() + " without a verdict.");
    }

    @Override public void stop(UUID requestKey, String actor) {
        var run = runs.findRequest(requestKey);
        if (run != null) runs.stop(run, actor);
    }

    private void verify(UUID snapshotId, String actor) { verification.enqueueForSystem(snapshotId, "OPTIMIZATION", actor); }
}
