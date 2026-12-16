package dev.loadpilot.experiments;

import jakarta.validation.Validator;
import jakarta.validation.constraints.*;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** Internal trusted-observer boundary. Never exposed as a browser-supplied status update. */
@Service
public class RunObservations {
    public enum InspectionGap { DENIED, NOT_VISIBLE, CHANGED, API_READ, UNVERIFIED }
    public record Observation(@NotNull UUID id, @NotNull UUID attemptId, @NotNull UUID submitOperationId,
                              @Positive long expectedRevision, @NotBlank @Size(max=63) String workerName,
                              @Pattern(regexp="[A-Za-z0-9._:-]{1,128}") String workerUid,
                              @NotNull RunLifecycle.WorkerState state, boolean allWorkersTerminated) {}
    private final JdbcTemplate db;
    private final RunIntents runs;
    private final Validator validator;
    public RunObservations(JdbcTemplate db, RunIntents runs, Validator validator) {
        this.db=db;this.runs=runs;this.validator=validator;
    }
    @Transactional public RunIntents.Run record(UUID runId, Observation input) {
        return record(runId, input, null);
    }
    @Transactional public RunIntents.Run record(UUID runId, Observation input, InspectionGap gap) {
        if (input==null || !validator.validate(input).isEmpty()) throw new ExperimentDrafts.Problem(400,"Provide a complete worker observation.");
        boolean terminalState=input.state()==RunLifecycle.WorkerState.SUCCEEDED || input.state()==RunLifecycle.WorkerState.FAILED || input.state()==RunLifecycle.WorkerState.TERMINATED;
        if ((input.state()!=RunLifecycle.WorkerState.UNREACHABLE && input.workerUid()==null) || (input.allWorkersTerminated() && !terminalState))
            throw new ExperimentDrafts.Problem(400,"Worker identity and termination evidence are inconsistent.");
        var locked=db.queryForList("SELECT id FROM experiment_run WHERE id=? FOR UPDATE",UUID.class,runId);
        if(locked.isEmpty()) throw new ExperimentDrafts.Problem(404,"Experiment run not found.");
        var prior=db.query("SELECT * FROM experiment_worker_observation WHERE id=?",(row,index)->new Observation(
                row.getObject("id",UUID.class),row.getObject("attempt_id",UUID.class),row.getObject("submit_operation_id",UUID.class),
                row.getLong("expected_revision"),row.getString("worker_name"),row.getString("worker_uid"),
                RunLifecycle.WorkerState.valueOf(row.getString("state")),row.getBoolean("all_workers_terminated")),input.id());
        var run=runs.get(runId);
        if(!prior.isEmpty()) {
            if(!prior.getFirst().equals(input) || !run.attemptId().equals(input.attemptId())) throw new ExperimentDrafts.Problem(409,"Observation identity was reused for different evidence.");
            return run;
        }
        if(run.revision()!=input.expectedRevision()) throw new ExperimentDrafts.Problem(409,"Run changed after the observation began. Reobserve the worker.");
        var submit=run.operations().stream().filter(op->op.kind().equals("SUBMIT")).findFirst().orElseThrow();
        if(!run.attemptId().equals(input.attemptId()) || !run.workerName().equals(input.workerName()) || !submit.id().equals(input.submitOperationId()))
            throw new ExperimentDrafts.Problem(409,"Observation does not match this attempt and submission intent.");
        if(run.workerUid()!=null && !Objects.equals(run.workerUid(),input.workerUid()))
            throw new ExperimentDrafts.Problem(409,"Worker UID changed. Keep recovery protection and reconcile the worker identity.");
        var next=run.status().observe(input.state(),input.allWorkersTerminated());
        // A Job can lose its active count before the terminal condition is published.
        // Retain the raw observation for replay, without restarting the submission lifecycle.
        boolean pendingAfterStart = input.state() == RunLifecycle.WorkerState.PENDING && Boolean.TRUE.equals(
                db.queryForObject("SELECT startup_observed_at IS NOT NULL FROM experiment_attempt WHERE id=?",
                        Boolean.class, run.attemptId()));
        if (pendingAfterStart && next != RunLifecycle.Status.STOPPING) next = RunLifecycle.Status.RECOVERY_REQUIRED;
        if(next==RunLifecycle.Status.CANCELLED && Set.of("DEADLINE","STARTUP","EXECUTION").contains(Objects.toString(db.queryForObject("SELECT stop_reason FROM experiment_run WHERE id=?",String.class,runId),"")))
            next=RunLifecycle.Status.FAILED;
        if(db.update("INSERT INTO experiment_worker_observation(id,run_id,attempt_id,submit_operation_id,expected_revision,worker_name,worker_uid,state,all_workers_terminated) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT (id) DO NOTHING",
                input.id(),runId,input.attemptId(),input.submitOperationId(),input.expectedRevision(),input.workerName(),input.workerUid(),input.state().name(),input.allWorkersTerminated())!=1)
            throw new ExperimentDrafts.Problem(409,"Observation identity was reused for different evidence.");
        db.update("UPDATE experiment_attempt SET worker_uid=COALESCE(worker_uid,?),worker_state=? WHERE id=?",input.workerUid(),pendingAfterStart ? "RUNNING" : input.state().name(),run.attemptId());
        if(input.state()==RunLifecycle.WorkerState.RUNNING)
            db.update("UPDATE experiment_attempt SET startup_observed_at=COALESCE(startup_observed_at,clock_timestamp()) WHERE id=?",run.attemptId());
        String reason = null;
        if (input.state() == RunLifecycle.WorkerState.UNREACHABLE) {
            // Persist only allowlisted diagnostics, never upstream response bodies or URLs.
            reason = switch (gap == null ? InspectionGap.UNVERIFIED : gap) {
                case DENIED -> "Worker inspection permission denied. Check the worker read grant.";
                case NOT_VISIBLE -> "The Job was not visible during inspection. Termination is unconfirmed.";
                case CHANGED -> "The Job identity or resource version changed during inspection. A stable read is required.";
                case API_READ -> "The Kubernetes API read failed or timed out. Worker status is unconfirmed.";
                case UNVERIFIED -> "The Kubernetes inspection did not return verifiable Job and Pod evidence.";
            };
        } else if (pendingAfterStart) {
            reason = "The Job reported Pending after startup. Waiting for a stable observation.";
        }
        db.update("""
                UPDATE experiment_run SET status=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP,
                    last_observation_reason=?,last_observed_at=clock_timestamp() WHERE id=?
                """,next.name(),reason,runId);
        if(input.state()!=RunLifecycle.WorkerState.UNREACHABLE)
            db.update("UPDATE experiment_operation SET status='CONFIRMED',updated_at=CURRENT_TIMESTAMP WHERE id=?",submit.id());
        if(next==RunLifecycle.Status.CANCELLED || (next==RunLifecycle.Status.FAILED && run.status()==RunLifecycle.Status.STOPPING))
            db.update("UPDATE experiment_operation SET status='CONFIRMED',updated_at=CURRENT_TIMESTAMP WHERE attempt_id=? AND kind='STOP'",run.attemptId());
        db.update("INSERT INTO access_audit(actor,action,object_type,object_id,outcome) VALUES ('worker-observer','WORKER_OBSERVED','EXPERIMENT',?,'SUCCESS')",runId);
        return runs.get(runId);
    }
}
