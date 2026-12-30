package dev.loadpilot.experiments;

import com.fasterxml.jackson.databind.*;
import dev.loadpilot.audit.AuditLog;
import dev.loadpilot.integrations.k6.*;
import dev.loadpilot.shared.Sha256;
import java.time.*;
import java.util.*;
import java.util.function.Supplier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** Immutable, sanitized whole-run output. Collection is internal; HTTP reads never query a cluster. */
@Service
public class RunResults {
    public record Evidence(UUID runId,UUID attemptId,UUID shardId,UUID planId,String planSha256,String jobUid,String podUid,
                           Instant startedAt,Instant finishedAt,int exitCode,String source,String scope,String availability,K6TerminalSummary.Summary summary) {}
    public record Saved(Evidence evidence,String sha256,OffsetDateTime recordedAt) {}
    public record View(UUID runId,String status,String verdict,String resultState,Saved result,RunPartialResults.Window partialHttp,
                       @com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL) String failureReason) {
        public View(UUID runId,String status,String verdict,String resultState,Saved result,RunPartialResults.Window partialHttp) {this(runId,status,verdict,resultState,result,partialHttp,null);}
    }
    private final JdbcTemplate db;private final RunIntents runs;private final ExecutionPlans plans;private final ObjectMapper json;
    private final RunPartialResults partial;
    public RunResults(JdbcTemplate db,RunIntents runs,ExecutionPlans plans,ObjectMapper json,RunPartialResults partial) {this.db=db;this.runs=runs;this.plans=plans;this.json=json.copy().enable(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS);this.partial=partial;}
    @Transactional(readOnly=true) public View read(UUID runId) {
        var run=runs.get(runId);var saved=saved(runId);
        return new View(runId,run.status().name(),run.verdict(),saved==null?run.status().terminal()?"NOT_COLLECTED":"WAITING":saved.evidence().availability(),saved,partial.latest(run),missingAccount(run,saved));
    }
    /** k6 stops itself with exit code 108. Without a recorded load start, no request was sent. */
    private String missingAccount(RunIntents.Run run,Saved saved) {
        if(run.status()!=RunLifecycle.Status.FAILED || saved==null || saved.evidence().exitCode()!=108) return null;
        var summary=saved.evidence().summary();
        if(summary==null || summary.measured()==null || summary.measured().scenarioStart()!=null) return null;
        try {return K6TestAccount.mountedBy(json.readTree(plans.get(run.id()).canonicalJson()))?K6TestAccount.missing(run.targetId()):null;}
        catch(com.fasterxml.jackson.core.JsonProcessingException unreadable) {return null;}
    }
    @Transactional(readOnly=true) public RunPartialResults.History liveHistory(UUID runId) {return partial.history(runs.get(runId));}
    @Transactional public Saved record(UUID runId,long revision,String jobUid,K6TerminalSummary.Collected collected) {
        if(db.queryForList("SELECT id FROM experiment_run WHERE id=? FOR UPDATE",UUID.class,runId).isEmpty()) throw new ExperimentDrafts.Problem(404,"Experiment run not found.");
        var run=runs.get(runId);var plan=plans.get(runId);var job=plans.workerJob(run);
        if(!run.status().terminal() || !Objects.equals(jobUid,run.workerUid()) || jobUid==null
                || run.operations().stream().noneMatch(op->op.id().equals(plan.submitOperationId()) && op.kind().equals("SUBMIT") && op.status().equals("CONFIRMED")))
            throw new ExperimentDrafts.Problem(409,"A terminal run and confirmed bound worker are required for final results.");
        K6TerminalSummary.Summary summary=null;
        try {
            if(collected==null || collected.podUid()==null || !collected.podUid().matches("[A-Za-z0-9._:-]{1,128}") || collected.startedAt()==null || collected.finishedAt()==null
                    || collected.finishedAt().isBefore(collected.startedAt()) || collected.exitCode()<0 || collected.exitCode()>255
                    || collected.finishedAt().isAfter(Instant.now().plusSeconds(5)) || (run.status()==RunLifecycle.Status.COMPLETED && collected.exitCode()!=0)
                    || Duration.between(collected.startedAt(),collected.finishedAt()).compareTo(Duration.ofSeconds(run.maximumSeconds()+5L))>0) throw new IllegalArgumentException();
            if(collected.summary()!=null) {
                var ticket=new RunDispatch.Ticket(run.id(),run.snapshotId(),run.revision(),run.attemptId(),run.shardId(),plan.submitOperationId(),run.workerName(),run.maximumSeconds(),run.deadlineAt());
                summary=new K6TerminalSummary(json).parse(json.writeValueAsString(collected.summary()),ticket,job);
                if(summary.durationMs()!=null && summary.durationMs()>Duration.between(collected.startedAt(),collected.finishedAt()).toMillis()+1000) throw new IllegalArgumentException();
            }
        } catch(Exception invalid) {throw new ExperimentDrafts.Problem(409,"Final result identity or numeric evidence cannot be verified.");}
        var evidence=new Evidence(run.id(),run.attemptId(),run.shardId(),plan.id(),plan.sha256(),jobUid,collected.podUid(),collected.startedAt(),collected.finishedAt(),collected.exitCode(),
                "k6 handleSummary / Kubernetes termination message","WHOLE_RUN_INCLUDING_WARMUP_NOT_SLO",
                summary==null?"SUMMARY_UNAVAILABLE":summary.availability(),summary);
        String text=encode(evidence),hash=Sha256.hex(text);var prior=saved(runId);
        if(prior!=null) {
            if(!prior.sha256().equals(hash) || !prior.evidence().equals(evidence)) throw new ExperimentDrafts.Problem(409,"This attempt already has different immutable result evidence.");
            return prior;
        }
        if(run.revision()!=revision) throw new ExperimentDrafts.Problem(409,"Run changed during final result collection. Reobserve before recording.");
        db.update("INSERT INTO experiment_worker_result(attempt_id,run_id,plan_id,job_uid,pod_uid,sha256,result_json) VALUES (?,?,?,?,?,?,?)",run.attemptId(),run.id(),plan.id(),jobUid,collected.podUid(),hash,text);
        AuditLog.record(db, "worker-results", "WORKER_RESULT_RECORDED", "EXPERIMENT", run.id());
        return saved(runId);
    }
    @Transactional(readOnly=true) public Saved saved(UUID runId) {
        var row=savedByRun(List.of(runId)).get(runId);
        return row==null?null:row.get();
    }
    /** Loads several results in one query. Each hash and identity is checked when its result is read. */
    @Transactional(readOnly=true) public Map<UUID,Supplier<Saved>> savedByRun(Collection<UUID> runIds) {
        var found=new HashMap<UUID,Supplier<Saved>>();
        if(runIds.isEmpty()) return found;
        db.query("SELECT * FROM experiment_worker_result WHERE run_id=ANY(?)",row->{
            UUID runId=row.getObject("run_id",UUID.class),attemptId=row.getObject("attempt_id",UUID.class),planId=row.getObject("plan_id",UUID.class);
            String jobUid=row.getString("job_uid"),podUid=row.getString("pod_uid"),text=row.getString("result_json"),hash=row.getString("sha256");
            var recordedAt=row.getObject("recorded_at",OffsetDateTime.class);
            found.put(runId,()->verifySaved(runId,attemptId,planId,jobUid,podUid,text,hash,recordedAt));
        },(Object)runIds.toArray(UUID[]::new));
        return found;
    }
    private Saved verifySaved(UUID runId,UUID attemptId,UUID planId,String jobUid,String podUid,String text,String hash,OffsetDateTime recordedAt) {
        try {
            if(text==null || hash==null || !Sha256.hex(text).equals(hash)) throw new IllegalArgumentException();
            var evidence=json.readValue(text,Evidence.class);
            if(!runId.equals(evidence.runId()) || !attemptId.equals(evidence.attemptId())
                    || !planId.equals(evidence.planId()) || !jobUid.equals(evidence.jobUid()) || !podUid.equals(evidence.podUid())) throw new IllegalArgumentException();
            return new Saved(evidence,hash,recordedAt);
        } catch(Exception corrupt) {throw new ExperimentDrafts.Problem(503,"Saved result integrity could not be verified.");}
    }
    private String encode(Evidence evidence) {
        try {return json.writeValueAsString(evidence);} catch(Exception impossible) {throw new IllegalStateException("Cannot serialize final result evidence.");}
    }
}
