package dev.loadpilot.optimization;

import com.fasterxml.jackson.annotation.JsonIgnore;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.audit.AuditLog;
import dev.loadpilot.experiments.*;
import dev.loadpilot.integrations.Inspection;
import dev.loadpilot.integrations.SystemInspector;
import dev.loadpilot.integrations.WorkerConnections;
import dev.loadpilot.integrations.WorkerCredentialVerifier;
import dev.loadpilot.integrations.k6.ExecutionSourcePolicy;
import dev.loadpilot.measurements.*;
import dev.loadpilot.optimization.OptimizationModels.*;
import dev.loadpilot.workloads.*;
import dev.loadpilot.workloads.WorkloadModels.*;
import jakarta.validation.Valid;
import jakarta.validation.constraints.AssertTrue;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Saved state of CPU/replica optimizations: readiness, start, progress, stop and results.
 * It never contacts the service except to read the original settings at start. OptimizationRunner does all changes,
 * and every step it takes is committed here, so progress, stop and restart recovery do not depend on one request.
 */
@Service
public class OptimizationService {
    /** Optional operator-provisioned target-cluster mutation adapter (never reuses read-only inspection accounts). */
    public interface TargetMutationAdapter {
        boolean isConfiguredFor(UUID targetId, String namespace, String deployment, String container);
        /** Asks the cluster whether the permission is still exact. Null means it is. */
        String permissionProblem(UUID targetId);
        /** When the permission ends, or null when it is not known to end. */
        Instant permissionExpiresAt(UUID targetId);
        WorkloadPort openPort(UUID targetId, String namespace, String deployment, String container, String authorizedDeploymentUid);
    }

    public record Readiness(
            boolean ready,
            String gate,
            String message,
            UUID targetId,
            String namespace,
            String deployment,
            String container,
            String workloadUid,
            Integer currentReplicas,
            Integer currentCpuMillicores,
            String currentMemoryRequest,
            String currentMemoryLimit,
            Integer requiredLoadRate,
            boolean mutationGrantConfigured
    ) {}

    public record StartRequest(
            @NotNull UUID snapshotId,
            @NotNull @Valid Policy policy,
            @NotBlank String authorizedDeploymentUid,
            @NotBlank String authorizedContainer,
            @AssertTrue boolean mutationAuthorized,
            @NotNull @Min(60) @Max(86400) Integer timeBudgetSeconds,
            Method method
    ) {}

    public record SessionSummary(
            UUID id,
            UUID snapshotId,
            UUID targetId,
            UUID workloadSessionId,
            String status,
            String algorithmVersion,
            Conclusion conclusion,
            Integer bestCandidateIndex,
            Integer bestAllocatedCpuMillicores,
            Integer recommendedReplicas,
            Integer recommendedCpuMillicores,
            String stopReason,
            RestorationState restorationState,
            String createdBy,
            OffsetDateTime createdAt,
            OffsetDateTime updatedAt,
            Phase phase,
            OffsetDateTime finishedAt,
            Method method
    ) {}

    /** What the search is doing now. The setup is null between setups. */
    public record Progress(
            int matchingResults,
            Integer timeBudgetSeconds,
            Integer trialSeconds,
            CandidateSpec setup,
            String setupReason,
            String waitingReason,
            OffsetDateTime waitingSince,
            @JsonIgnore String owner
    ) {}

    public record Trial(
            int candidateIndex,
            int trialIndex,
            UUID runId,
            SloVerdict.Outcome outcome,
            Double latencyMs,
            Double errorRatio,
            Double achievedRate,
            String note,
            OffsetDateTime startedAt,
            OffsetDateTime recordedAt,
            @JsonIgnore UUID requestKey
    ) {}

    public record SessionView(
            SessionSummary summary,
            Policy policy,
            Progress progress,
            List<CandidateObservation> candidates,
            List<Trial> trials,
            List<RankedCandidate> rankedFeasible,
            WorkloadControlService.SessionView workloadSession
    ) {
        Phase phase() { return summary.phase(); }
        boolean active() { return "ACTIVE".equals(summary.status()); }
        CandidateSpec baseline() {
            return new CandidateSpec(workloadSession.originalFields().replicas(), workloadSession.originalFields().cpuRequestMillicores());
        }
        /** Tests of the setup that is being measured now. */
        List<Trial> activeTrials() { return trials.stream().filter(t -> t.candidateIndex() == candidates.size() + 1).toList(); }
        long remainingSeconds(Instant now) {
            return progress.timeBudgetSeconds() - Duration.between(summary.createdAt().toInstant(), now).toSeconds();
        }
    }

    /** Best of 3: two matching results decide a setup. */
    static final int MATCHING_RESULTS = 2;
    /** Extra time the permission must still be valid after the time limit, to put the original settings back. */
    private static final Duration RESTORE_MARGIN = Duration.ofMinutes(15);

    private final JdbcTemplate db;
    private final ExperimentSnapshots.Store snapshots;
    private final WorkloadControlService workloads;
    private final ObjectMapper json;
    private final TransactionTemplate tx;
    private final SystemInspector inspector;
    private final WorkerConnections workers;
    private final ExecutionSourcePolicy sourcePolicy;
    private final RunIntents runs;
    private final TargetMutationAdapter mutationAdapter;
    private final boolean monitoring;
    /** Identifies this process, so a search started by an earlier one is recognised after a restart. */
    private final String owner = "opt-" + UUID.randomUUID();

    public OptimizationService(JdbcTemplate db, ExperimentSnapshots.Store snapshots, WorkloadControlService workloads, ObjectMapper json,
                               PlatformTransactionManager transactions, SystemInspector inspector, WorkerConnections workers,
                               ExecutionSourcePolicy sourcePolicy, RunIntents runs, TargetMutationAdapter mutationAdapter,
                               @Value("${platform.execution.monitor-enabled:false}") boolean monitoring) {
        this.db = db;
        this.snapshots = snapshots;
        this.workloads = workloads;
        this.json = json;
        this.tx = new TransactionTemplate(transactions);
        this.inspector = inspector;
        this.workers = workers;
        this.sourcePolicy = sourcePolicy;
        this.runs = runs;
        this.mutationAdapter = mutationAdapter;
        this.monitoring = monitoring;
    }

    public String owner() { return owner; }

    private record EvaluatedReadiness(Readiness readiness, ExperimentSnapshots.Inputs inputs, Instant workerTokenExpiresAt) {}

    /** Preflight check for CPU/replica optimization on a finalized snapshot. Never mutates workloads. */
    public Readiness readiness(UUID snapshotId) {
        return evaluateReadiness(snapshotId).readiness();
    }

    private EvaluatedReadiness evaluateReadiness(UUID snapshotId) {
        var snapshot = snapshots.get(snapshotId);
        var inputs = snapshot.inputs();
        var target = inputs.target();
        Integer reqRate = inputs.measurementRate() != null ? inputs.measurementRate()
                : inputs.settings() != null ? inputs.settings().minimumRate() : null;
        if (inputs.sloPolicy() == null) {
            return new EvaluatedReadiness(new Readiness(false, "SLO_POLICY_REQUIRED", "Snapshot lacks an explicit SLO policy for optimization.",
                    target.id(), target.namespace(), target.deployment(), target.container(), null, null, null, null, null, reqRate, false), inputs, null);
        }
        try {
            runs.verifySnapshotScope(snapshotId);
        } catch (ExperimentDrafts.Problem problem) {
            return new EvaluatedReadiness(new Readiness(false, "SNAPSHOT_SCOPE_INVALID", problem.getMessage(),
                    target.id(), target.namespace(), target.deployment(), target.container(), null, null, null, null, null, reqRate, false), inputs, null);
        }
        try {
            sourcePolicy.verify(inputs);
        } catch (ExperimentDrafts.Problem problem) {
            return new EvaluatedReadiness(new Readiness(false, "INVALID_SCRIPT_POLICY", problem.getMessage(),
                    target.id(), target.namespace(), target.deployment(), target.container(), null, null, null, null, null, reqRate, false), inputs, null);
        }
        Instant workerTokenExpiresAt = null;
        if (workers != null) {
            var workerCheck = workers.check(target.id());
            if (workerCheck.state() != WorkerCredentialVerifier.State.READY) {
                return new EvaluatedReadiness(new Readiness(false, "WORKER_CONNECTION_NOT_READY", workerCheck.message(),
                        target.id(), target.namespace(), target.deployment(), target.container(), null, null, null, null, null, reqRate, false), inputs, null);
            }
            workerTokenExpiresAt = workerCheck.tokenExpiresAt();
        }
        String workloadUid = null;
        Integer curReplicas = null;
        Integer curCpu = null;
        String curMemReq = null;
        String curMemLim = null;
        if (inspector != null) {
            try {
                Inspection inspected = inspector.resources(target.id());
                if (inspected != null && inspected.workload() != null) {
                    workloadUid = inspected.workload().uid();
                    curReplicas = inspected.workload().desiredReplicas();
                }
                if (inspected != null && inspected.pods() != null && !inspected.pods().isEmpty()) {
                    var pod = inspected.pods().getFirst();
                    if (pod.cpuRequestMillicores() != null) curCpu = pod.cpuRequestMillicores().intValue();
                    if (pod.memoryRequestBytes() != null) curMemReq = pod.memoryRequestBytes().toPlainString() + "B";
                    if (pod.memoryLimitBytes() != null) curMemLim = pod.memoryLimitBytes().toPlainString() + "B";
                }
            } catch (RuntimeException ignored) {
                // Keep workload metadata null when target inspection is offline.
            }
        }
        boolean grantConfigured = mutationAdapter != null
                && mutationAdapter.isConfiguredFor(target.id(), target.namespace(), target.deployment(), target.container());
        if (!grantConfigured) {
            return new EvaluatedReadiness(new Readiness(false, "MUTATION_GRANT_REQUIRED",
                    "Target-cluster Deployment mutation grant is not configured for " + target.namespace() + "/" + target.deployment()
                            + " (" + target.container() + "). Read-only inspection accounts and k6 worker credentials cannot mutate target workloads.",
                    target.id(), target.namespace(), target.deployment(), target.container(),
                    workloadUid, curReplicas, curCpu, curMemReq, curMemLim, reqRate, false), inputs, workerTokenExpiresAt);
        }
        if (!monitoring) {
            return new EvaluatedReadiness(new Readiness(false, "MONITOR_DISABLED", RunStarts.Gate.MONITOR_DISABLED.message(),
                    target.id(), target.namespace(), target.deployment(), target.container(),
                    workloadUid, curReplicas, curCpu, curMemReq, curMemLim, reqRate, true), inputs, workerTokenExpiresAt);
        }
        if (workloadUid == null || workloadUid.isBlank()) {
            return new EvaluatedReadiness(new Readiness(false, "TARGET_INSPECTION_REQUIRED",
                    "Cannot verify target Deployment UID via read-only inspection before authorizing workload mutation.",
                    target.id(), target.namespace(), target.deployment(), target.container(),
                    null, curReplicas, curCpu, curMemReq, curMemLim, reqRate, true), inputs, workerTokenExpiresAt);
        }
        return new EvaluatedReadiness(new Readiness(true, "READY",
                "Optimization is ready for bounded CPU/replica trials (memory stays fixed; original fields restore automatically on every exit).",
                target.id(), target.namespace(), target.deployment(), target.container(),
                workloadUid, curReplicas, curCpu, curMemReq, curMemLim, reqRate, true), inputs, workerTokenExpiresAt);
    }

    /** Checks explicit authorization, scope and live permission. Changes nothing. */
    public Readiness authorize(StartRequest request) {
        return authorizeForStart(request).readiness();
    }

    private EvaluatedReadiness authorizeForStart(StartRequest request) {
        if (!request.mutationAuthorized()) {
            throw new ExperimentDrafts.Problem(400, "Explicit workload mutation authorization is required.");
        }
        var evaluated = evaluateReadiness(request.snapshotId());
        var preflight = evaluated.readiness();
        if (!preflight.mutationGrantConfigured()) {
            throw new ExperimentDrafts.Problem(403, preflight.message());
        }
        if (!preflight.ready()) {
            throw new ExperimentDrafts.Problem(409, preflight.message());
        }
        if (!request.authorizedDeploymentUid().equals(preflight.workloadUid())
                || !request.authorizedContainer().equals(preflight.container())) {
            throw new ExperimentDrafts.Problem(409, "Authorized Deployment UID or container no longer matches the target workload.");
        }
        String refused = mutationAdapter.permissionProblem(preflight.targetId());
        if (refused != null) throw new ExperimentDrafts.Problem(403, refused);
        return evaluated;
    }

    /**
     * Saves a new search and returns at once. Reads the original settings and saves them with exclusive ownership.
     * Nothing is changed here; the runner picks the session up.
     */
    public SessionView start(StartRequest request, String actor) {
        var evaluated = authorizeForStart(request);
        var preflight = evaluated.readiness();
        var method = request.method() == null ? Method.SEARCH : request.method();
        boolean grid = method == Method.FULL_GRID;
        if (grid && request.policy().setups() > FullGrid.MAXIMUM_SETUPS)
            throw new ExperimentDrafts.Problem(400, "These bounds give " + request.policy().setups() + " setups. A full grid can test up to " + FullGrid.MAXIMUM_SETUPS + ".");
        var policy = grid ? request.policy().withMaximumCandidates(request.policy().setups()) : request.policy();
        var inputs = evaluated.inputs();
        var settings = inputs.settings();
        if (!"experiment-input-v5".equals(inputs.schemaVersion()) || inputs.executionBounds() == null)
            throw new ExperimentDrafts.Problem(409, "Review a new snapshot before optimizing.");
        if (policy.requiredLoadRate() < settings.minimumRate() || policy.requiredLoadRate() > settings.maximumRate())
            throw new ExperimentDrafts.Problem(400, "The required load must be between " + settings.minimumRate() + " and " + settings.maximumRate() + " iterations/s.");
        if (policy.setups() < 2 || policy.maximumCandidates() < 2)
            throw new ExperimentDrafts.Problem(400, "Allow at least two setups, so there is something to compare.");
        long trialSeconds = inputs.executionBounds().maximumAttemptSeconds(settings);
        int least = grid ? policy.setups() : 2; // A grid is only useful when it can finish.
        long needed = (long) least * MATCHING_RESULTS * trialSeconds;
        if (request.timeBudgetSeconds() < needed)
            throw new ExperimentDrafts.Problem(400, "Allow at least " + Math.ceilDiv(needed, 60L) + " minutes: " + least + " setups with " + MATCHING_RESULTS + " tests each.");
        requireValidUntil(mutationAdapter.permissionExpiresAt(preflight.targetId()), request.timeBudgetSeconds(), "change");
        requireValidUntil(evaluated.workerTokenExpiresAt(), request.timeBudgetSeconds(), "load test");

        UUID id = UUID.randomUUID();
        try (var port = mutationAdapter.openPort(preflight.targetId(), preflight.namespace(), preflight.deployment(),
                preflight.container(), request.authorizedDeploymentUid())) {
            tx.executeWithoutResult(status -> {
                var workload = workloads.acquireAndSnapshot(preflight.targetId(), "opt-" + id, 600, port, actor);
                if (!workload.workloadUid().equals(request.authorizedDeploymentUid()))
                    throw new ExperimentDrafts.Problem(409, "The Deployment was replaced after you approved it. Check it again.");
                // The target row is locked now, so no other run can be reserved until this commits.
                if (runs.hasActiveOrUnresolvedRun(preflight.targetId()) || Boolean.TRUE.equals(db.queryForObject(
                        "SELECT EXISTS (SELECT 1 FROM adaptive_load_session WHERE target_id = ? AND status = 'ACTIVE')", Boolean.class, preflight.targetId())))
                    throw new ExperimentDrafts.Problem(409, "A load test or capacity search is using this service. Wait until it ends.");
                db.update("""
                        INSERT INTO optimization_session
                            (id, snapshot_id, target_id, workload_session_id, status, algorithm_version,
                             policy_json, conclusion, restoration_state, created_by, owner_id, mutation_authorized,
                             authorized_deployment_uid, authorized_container, phase, matching_results, time_budget_seconds, trial_seconds, method)
                        VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, 'CONTINUE', 'NOT_REQUIRED', ?, ?, TRUE, ?, ?, 'PREPARING', ?, ?, ?, ?)
                        """, id, request.snapshotId(), preflight.targetId(), workload.id(), method.version(), encode(policy),
                        actor, owner, request.authorizedDeploymentUid(), request.authorizedContainer(),
                        MATCHING_RESULTS, request.timeBudgetSeconds(), trialSeconds, method.name());
                audit(actor, "OPTIMIZATION_STARTED", id, "SUCCESS");
            });
        }
        return get(id);
    }

    private static void requireValidUntil(Instant expires, int seconds, String kind) {
        if (expires != null && expires.isBefore(Instant.now().plusSeconds(seconds).plus(RESTORE_MARGIN)))
            throw new ExperimentDrafts.Problem(409, "The " + kind + " token ends before this search could finish and restore the service. Save a longer token or shorten the time limit.");
    }

    // Steps of the runner. Each one applies only while the search is still active, so a stop always wins.

    List<UUID> unfinished() {
        return db.queryForList("SELECT id FROM optimization_session WHERE phase <> 'FINISHED' ORDER BY created_at", UUID.class);
    }

    /** The owner renews its lease at every step, so an old heartbeat means that its process is gone. */
    boolean takeOver(UUID id, String previous, String next, Duration silence) {
        return db.update("""
                UPDATE optimization_session s SET owner_id = ? WHERE s.id = ? AND s.owner_id = ? AND s.phase <> 'FINISHED'
                    AND EXISTS (SELECT 1 FROM workload_lease l WHERE l.target_id = s.target_id
                        AND l.heartbeat_at <= clock_timestamp() - ? * INTERVAL '1 second')
                """, next, id, previous, silence.toSeconds()) == 1;
    }

    /** One fixed-load snapshot shared by every test, so all setups are measured with identical inputs. */
    UUID trialSnapshot(UUID id) {
        return tx.execute(status -> {
            var row = db.queryForMap("SELECT snapshot_id, trial_snapshot_id, policy_json, created_by FROM optimization_session WHERE id = ? FOR UPDATE", id);
            if (row.get("trial_snapshot_id") != null) return (UUID) row.get("trial_snapshot_id");
            int rate = decode((String) row.get("policy_json"), Policy.class).requiredLoadRate();
            UUID derived = snapshots.deriveSingleRunTrial((UUID) row.get("snapshot_id"), rate, "Optimization at " + rate + " iter/s", (String) row.get("created_by")).id();
            db.update("UPDATE optimization_session SET trial_snapshot_id = ? WHERE id = ?", derived, id);
            return derived;
        });
    }

    boolean beginSetup(UUID id, CandidateSpec spec, String reason) {
        return db.update("""
                UPDATE optimization_session SET phase = 'CHANGING', active_replicas = ?, active_cpu_m = ?, active_reason = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ? AND status = 'ACTIVE' AND phase = 'PREPARING'
                """, spec.replicas(), spec.cpuMillicores(), reason, id) == 1;
    }

    void beginMeasuring(UUID id) {
        db.update("UPDATE optimization_session SET phase = 'MEASURING', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'ACTIVE' AND phase = 'CHANGING'", id);
    }

    /** Saves the key of the next test before the run is requested. Null when the search was stopped. */
    Trial openTrial(SessionView view) {
        UUID id = view.summary().id();
        int setup = view.candidates().size() + 1, index = view.activeTrials().size() + 1;
        return tx.execute(status -> {
            if (!lockActive(id)) return null;
            UUID key = UUID.randomUUID();
            db.update("INSERT INTO optimization_trial(id, session_id, candidate_index, trial_index, request_key) VALUES (?, ?, ?, ?, ?)",
                    UUID.randomUUID(), id, setup, index, key);
            return new Trial(setup, index, null, null, null, null, null, null, null, null, key);
        });
    }

    void attachRun(UUID requestKey, UUID runId) {
        db.update("UPDATE optimization_trial SET run_id = ? WHERE request_key = ?", runId, requestKey);
    }

    void recordTrial(UUID requestKey, TrialRuns.Result result) {
        db.update("""
                UPDATE optimization_trial SET outcome = ?, latency_ms = ?, error_ratio = ?, achieved_rate = ?, note = ?, recorded_at = CURRENT_TIMESTAMP
                WHERE request_key = ? AND outcome IS NULL
                """, result.outcome().name(), result.latencyMs(), result.errorRatio(), result.achievedRate(), result.note(), requestKey);
    }

    void recordSetup(SessionView view, CandidateVerdict verdict, Trial evidence, String note) {
        UUID id = view.summary().id();
        var observation = new CandidateObservation(view.candidates().size() + 1, view.progress().setup(), view.policy().requiredLoadRate(),
                verdict != CandidateVerdict.ROLLOUT_FAILED, verdict, evidence == null ? null : evidence.latencyMs(),
                evidence == null ? null : evidence.errorRatio(), evidence == null ? null : evidence.runId(), view.progress().setupReason(), note);
        tx.executeWithoutResult(status -> {
            if (!lockActive(id)) return;
            persistCandidate(id, view.policy(), observation);
            db.update("""
                    UPDATE optimization_session SET phase = 'PREPARING', active_replicas = NULL, active_cpu_m = NULL, active_reason = NULL,
                        updated_at = CURRENT_TIMESTAMP WHERE id = ?
                    """, id);
        });
    }

    /** Returns when the waiting began. */
    Instant waiting(UUID id, String reason) {
        return db.query("""
                UPDATE optimization_session SET waiting_reason = ?, waiting_since = COALESCE(waiting_since, clock_timestamp())
                WHERE id = ? AND status = 'ACTIVE' RETURNING waiting_since
                """, (row, i) -> row.getObject(1, OffsetDateTime.class).toInstant(), reason, id).stream().findFirst().orElse(null);
    }

    void clearWaiting(UUID id) {
        db.update("UPDATE optimization_session SET waiting_reason = NULL, waiting_since = NULL WHERE id = ?", id);
    }

    void conclude(UUID id, Decision decision) { end(id, "COMPLETED", decision, "optimizer", "OPTIMIZATION_FINISHED"); }

    void interrupt(UUID id, String reason) {
        var view = get(id);
        end(id, "FAILED", CoordinateSearchOptimizer.early(view.policy(), view.candidates(), Conclusion.INTERRUPTED, reason), "optimizer", "OPTIMIZATION_INTERRUPTED");
    }

    /** Every end of a search leads to restoring. */
    private void end(UUID id, String status, Decision decision, String actor, String action) {
        var best = decision.bestTested();
        tx.executeWithoutResult(ignored -> {
            int changed = db.update("""
                    UPDATE optimization_session
                    SET status = ?, conclusion = ?, best_candidate_index = ?, best_allocated_cpu_m = ?, recommended_replicas = ?, recommended_cpu_m = ?,
                        stop_reason = ?, phase = 'RESTORING', active_replicas = NULL, active_cpu_m = NULL, active_reason = NULL,
                        waiting_reason = NULL, waiting_since = NULL, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ? AND status = 'ACTIVE'
                    """, status, decision.conclusion().name(),
                    best == null ? null : best.observation().candidateIndex(),
                    best == null ? null : best.totalAllocatedCpuMillicores(),
                    best == null ? null : best.observation().spec().replicas(),
                    best == null ? null : best.observation().spec().cpuMillicores(), decision.reason(), id);
            if (changed == 1) audit(actor, action, id, "FAILED".equals(status) ? "FAILURE" : "SUCCESS");
        });
    }

    void recordRestoration(UUID id, RestorationState state, boolean finished) {
        db.update("""
                UPDATE optimization_session SET restoration_state = ?, phase = CASE WHEN ? THEN 'FINISHED' ELSE phase END,
                    finished_at = CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE finished_at END, updated_at = CURRENT_TIMESTAMP
                WHERE id = ? AND status <> 'ACTIVE'
                """, state.name(), finished, finished, id);
    }

    SessionView reopenRestore(UUID id, String actor) {
        tx.executeWithoutResult(status -> {
            var view = get(id);
            if (view.active() || view.workloadSession() == null || view.workloadSession().restorationState() == RestorationState.RESTORED)
                throw new ExperimentDrafts.Problem(409, "There is nothing to restore.");
            db.update("UPDATE optimization_session SET phase = 'RESTORING', finished_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status <> 'ACTIVE'", id);
            audit(actor, "OPTIMIZATION_RESTORE_RETRIED", id, "SUCCESS");
        });
        return get(id);
    }

    private boolean lockActive(UUID id) {
        return db.queryForList("SELECT status FROM optimization_session WHERE id = ? FOR UPDATE", String.class, id).equals(List.of("ACTIVE"));
    }

    private void audit(String actor, String action, UUID id, String outcome) {
        AuditLog.record(db, actor, action, "EXPERIMENT", id, outcome);
    }

    @Transactional(readOnly = true)
    public SessionView get(UUID sessionId) {
        var rows = db.query("SELECT * FROM optimization_session WHERE id = ?",
                (row, i) -> new Object[]{mapSummary(row), decode(row.getString("policy_json"), Policy.class), mapProgress(row)}, sessionId);
        if (rows.isEmpty()) throw new ExperimentDrafts.Problem(404, "Optimization session not found.");
        SessionSummary summary = (SessionSummary) rows.getFirst()[0];
        Policy policy = (Policy) rows.getFirst()[1];
        List<CandidateObservation> candidates = db.query(
                "SELECT * FROM optimization_candidate WHERE session_id = ? ORDER BY candidate_index",
                (row, i) -> new CandidateObservation(
                        row.getInt("candidate_index"),
                        new CandidateSpec(row.getInt("replicas"), row.getInt("cpu_millicores")),
                        row.getInt("tested_load_rate"),
                        row.getBoolean("rollout_succeeded"),
                        CandidateVerdict.valueOf(row.getString("verdict")),
                        row.getObject("measured_p95_ms") == null ? null : row.getDouble("measured_p95_ms"),
                        row.getObject("measured_error_ratio") == null ? null : row.getDouble("measured_error_ratio"),
                        row.getObject("evidence_id", UUID.class),
                        row.getString("selection_reason"),
                        row.getString("note")
                ), sessionId);
        var ranked = CoordinateSearchOptimizer.rankFeasible(policy, candidates);
        var wk = summary.workloadSessionId() == null ? null : workloads.getSession(summary.workloadSessionId());
        List<Trial> trials = db.query("SELECT * FROM optimization_trial WHERE session_id = ? ORDER BY candidate_index, trial_index",
                (row, i) -> new Trial(row.getInt("candidate_index"), row.getInt("trial_index"), row.getObject("run_id", UUID.class),
                        row.getString("outcome") == null ? null : SloVerdict.Outcome.valueOf(row.getString("outcome")),
                        row.getObject("latency_ms", Double.class), row.getObject("error_ratio", Double.class), row.getObject("achieved_rate", Double.class),
                        row.getString("note"), row.getObject("started_at", OffsetDateTime.class), row.getObject("recorded_at", OffsetDateTime.class),
                        row.getObject("request_key", UUID.class)), sessionId);
        return new SessionView(summary, policy, (Progress) rows.getFirst()[2], candidates, trials, ranked, wk);
    }

    @Transactional(readOnly = true)
    public List<SessionSummary> list(UUID targetId, int limit) {
        int capped = Math.max(1, Math.min(limit, 100));
        if (targetId != null) {
            return db.query("SELECT * FROM optimization_session WHERE target_id = ? ORDER BY created_at DESC LIMIT ?",
                    (row, i) -> mapSummary(row), targetId, capped);
        }
        return db.query("SELECT * FROM optimization_session ORDER BY created_at DESC LIMIT ?",
                (row, i) -> mapSummary(row), capped);
    }

    /** Takes effect at once. The runner then stops the running test and restores the service. */
    public SessionView stop(UUID sessionId, String actor) {
        var view = get(sessionId);
        end(sessionId, "CANCELLED", CoordinateSearchOptimizer.early(view.policy(), view.candidates(), Conclusion.CANCELLED, "Stopped by a person."),
                actor, "OPTIMIZATION_STOPPED");
        return get(sessionId);
    }

    private void persistCandidate(UUID sessionId, Policy policy, CandidateObservation obs) {
        db.update("""
                INSERT INTO optimization_candidate
                    (id, session_id, candidate_index, replicas, cpu_millicores, total_allocated_cpu_m,
                     tested_load_rate, rollout_succeeded, verdict, feasible, measured_p95_ms,
                     measured_error_ratio, evidence_id, selection_reason, note)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """, UUID.randomUUID(), sessionId, obs.candidateIndex(), obs.spec().replicas(),
                obs.spec().cpuMillicores(), policy.totalAllocatedCpuMillicores(obs.spec()),
                obs.testedLoadRate(), obs.rolloutSucceeded(), obs.verdict().name(),
                obs.isFeasible(policy), obs.measuredP95LatencyMs(), obs.measuredErrorRatio(),
                obs.evidenceId(), obs.selectionReason(), obs.note());
    }

    private static SessionSummary mapSummary(ResultSet row) throws SQLException {
        return new SessionSummary(
                row.getObject("id", UUID.class),
                row.getObject("snapshot_id", UUID.class),
                row.getObject("target_id", UUID.class),
                row.getObject("workload_session_id", UUID.class),
                row.getString("status"),
                row.getString("algorithm_version"),
                Conclusion.valueOf(row.getString("conclusion")),
                row.getObject("best_candidate_index") == null ? null : row.getInt("best_candidate_index"),
                row.getObject("best_allocated_cpu_m") == null ? null : row.getInt("best_allocated_cpu_m"),
                row.getObject("recommended_replicas") == null ? null : row.getInt("recommended_replicas"),
                row.getObject("recommended_cpu_m") == null ? null : row.getInt("recommended_cpu_m"),
                row.getString("stop_reason"),
                RestorationState.valueOf(row.getString("restoration_state")),
                row.getString("created_by"),
                row.getObject("created_at", OffsetDateTime.class),
                row.getObject("updated_at", OffsetDateTime.class),
                Phase.valueOf(row.getString("phase")),
                row.getObject("finished_at", OffsetDateTime.class),
                Method.valueOf(row.getString("method"))
        );
    }

    private static Progress mapProgress(ResultSet row) throws SQLException {
        return new Progress(row.getInt("matching_results"), row.getObject("time_budget_seconds", Integer.class), row.getObject("trial_seconds", Integer.class),
                row.getObject("active_replicas") == null ? null : new CandidateSpec(row.getInt("active_replicas"), row.getInt("active_cpu_m")),
                row.getString("active_reason"), row.getString("waiting_reason"), row.getObject("waiting_since", OffsetDateTime.class), row.getString("owner_id"));
    }

    private String encode(Object value) {
        try { return json.writeValueAsString(value); }
        catch (Exception e) { throw new IllegalStateException("Cannot serialize optimization payload.", e); }
    }

    private <T> T decode(String value, Class<T> type) {
        try { return json.readValue(value, type); }
        catch (Exception e) { throw new IllegalStateException("Cannot deserialize optimization payload.", e); }
    }
}
