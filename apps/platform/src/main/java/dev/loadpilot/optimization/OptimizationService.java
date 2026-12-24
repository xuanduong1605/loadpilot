package dev.loadpilot.optimization;

import com.fasterxml.jackson.databind.ObjectMapper;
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
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.*;
import java.util.function.BooleanSupplier;
import java.util.function.Supplier;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Coordinates the bounded test-optimize-retest loop (F-007 & F-008 / LP-02) over a single shared
 * workload control, measurement, and deterministic SLO evaluation pipeline.
 *
 * Transaction safety:
 * - execute() does NOT hold a single long-lived transaction across external Kubernetes mutations or load tests.
 * - Lease acquisition and original-field capture commit BEFORE any cluster patch.
 * - Each candidate observation commits immediately so progress and operator cancellation (/stop) are visible mid-run.
 * - Restoration always executes in its own committed transaction and is reconcilable after restart.
 */
@Service
public class OptimizationService {
    /** Evaluates one applied candidate at the exact required load and returns scoped measurement evidence. */
    @FunctionalInterface
    public interface CandidateEvaluator {
        MeasurementEvidence measure(CandidateSpec candidate, int requiredLoadRate);
    }

    /** Optional operator-provisioned target-cluster mutation adapter (never reuses read-only inspection accounts). */
    public interface TargetMutationAdapter {
        boolean isConfiguredFor(UUID targetId, String namespace, String deployment, String container);
        /** Asks the cluster whether the permission is still exact. Null means it is. */
        String permissionProblem(UUID targetId);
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
            @AssertTrue boolean mutationAuthorized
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
            OffsetDateTime updatedAt
    ) {}

    public record SessionView(
            SessionSummary summary,
            Policy policy,
            List<CandidateObservation> candidates,
            List<RankedCandidate> rankedFeasible,
            WorkloadControlService.SessionView workloadSession
    ) {}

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

    public OptimizationService(JdbcTemplate db, ExperimentSnapshots.Store snapshots,
                               WorkloadControlService workloads, ObjectMapper json) {
        this(db, snapshots, workloads, json, null, null, null, null, null, null);
    }

    @Autowired
    public OptimizationService(
            JdbcTemplate db,
            ExperimentSnapshots.Store snapshots,
            WorkloadControlService workloads,
            ObjectMapper json,
            @Autowired(required = false) PlatformTransactionManager txManager,
            @Autowired(required = false) SystemInspector inspector,
            @Autowired(required = false) WorkerConnections workers,
            @Autowired(required = false) ExecutionSourcePolicy sourcePolicy,
            @Autowired(required = false) RunIntents runs,
            @Autowired(required = false) TargetMutationAdapter mutationAdapter) {
        this.db = db;
        this.snapshots = snapshots;
        this.workloads = workloads;
        this.json = json;
        this.tx = txManager == null ? null : new TransactionTemplate(txManager);
        this.inspector = inspector;
        this.workers = workers;
        this.sourcePolicy = sourcePolicy;
        this.runs = runs;
        this.mutationAdapter = mutationAdapter;
    }

    private <T> T inTx(Supplier<T> work) {
        return tx == null ? work.get() : tx.execute(status -> work.get());
    }

    private void inTxVoid(Runnable work) {
        if (tx == null) {
            work.run();
        } else {
            tx.executeWithoutResult(status -> work.run());
        }
    }

    /** Preflight check for CPU/replica optimization on a finalized snapshot. Never mutates workloads. */
    public Readiness readiness(UUID snapshotId) {
        var snapshot = snapshots.get(snapshotId);
        var inputs = snapshot.inputs();
        var target = inputs.target();
        Integer reqRate = inputs.measurementRate() != null ? inputs.measurementRate()
                : inputs.settings() != null ? inputs.settings().minimumRate() : null;
        if (inputs.sloPolicy() == null) {
            return new Readiness(false, "SLO_POLICY_REQUIRED", "Snapshot lacks an explicit SLO policy for optimization.",
                    target.id(), target.namespace(), target.deployment(), target.container(), null, null, null, null, null, reqRate, false);
        }
        if (runs != null) {
            try {
                runs.verifySnapshotScope(snapshotId);
            } catch (ExperimentDrafts.Problem problem) {
                return new Readiness(false, "SNAPSHOT_SCOPE_INVALID", problem.getMessage(),
                        target.id(), target.namespace(), target.deployment(), target.container(), null, null, null, null, null, reqRate, false);
            }
        }
        if (sourcePolicy != null) {
            try {
                sourcePolicy.verify(inputs);
            } catch (ExperimentDrafts.Problem problem) {
                return new Readiness(false, "INVALID_SCRIPT_POLICY", problem.getMessage(),
                        target.id(), target.namespace(), target.deployment(), target.container(), null, null, null, null, null, reqRate, false);
            }
        }
        if (workers != null) {
            var workerCheck = workers.check(target.id());
            if (workerCheck.state() != WorkerCredentialVerifier.State.READY) {
                return new Readiness(false, "WORKER_CONNECTION_NOT_READY", workerCheck.message(),
                        target.id(), target.namespace(), target.deployment(), target.container(), null, null, null, null, null, reqRate, false);
            }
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
            return new Readiness(false, "MUTATION_GRANT_REQUIRED",
                    "Target-cluster Deployment mutation grant is not configured for " + target.namespace() + "/" + target.deployment()
                            + " (" + target.container() + "). Read-only inspection accounts and k6 worker credentials cannot mutate target workloads.",
                    target.id(), target.namespace(), target.deployment(), target.container(),
                    workloadUid, curReplicas, curCpu, curMemReq, curMemLim, reqRate, false);
        }
        if (workloadUid == null || workloadUid.isBlank()) {
            return new Readiness(false, "TARGET_INSPECTION_REQUIRED",
                    "Cannot verify target Deployment UID via read-only inspection before authorizing workload mutation.",
                    target.id(), target.namespace(), target.deployment(), target.container(),
                    null, curReplicas, curCpu, curMemReq, curMemLim, reqRate, true);
        }
        return new Readiness(true, "READY",
                "Optimization is ready for bounded CPU/replica trials (memory stays fixed; original fields restore automatically on every exit).",
                target.id(), target.namespace(), target.deployment(), target.container(),
                workloadUid, curReplicas, curCpu, curMemReq, curMemLim, reqRate, true);
    }

    /** Checks explicit authorization, scope and live permission. Changes nothing. */
    public Readiness authorize(StartRequest request) {
        if (!request.mutationAuthorized()) {
            throw new ExperimentDrafts.Problem(400, "Explicit workload mutation authorization is required.");
        }
        var preflight = readiness(request.snapshotId());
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
        return preflight;
    }

    public SessionView startAuthorized(StartRequest request, CandidateEvaluator evaluator, String actor) {
        var preflight = authorize(request);
        var port = mutationAdapter.openPort(preflight.targetId(), preflight.namespace(),
                preflight.deployment(), preflight.container(), request.authorizedDeploymentUid());
        String ownerId = "opt-" + UUID.randomUUID();
        return execute(request.snapshotId(), request.policy(), ownerId, port, evaluator, () -> false, actor,
                true, request.authorizedDeploymentUid(), request.authorizedContainer());
    }

    /**
     * Executes a complete coordinated optimization loop using discrete transactions:
     * 1. Acquires exclusive workload lease and snapshots original CPU/replicas in a committed transaction BEFORE any mutation.
     * 2. Generates bounded deduplicated candidates with CoordinateSearchOptimizer.
     * 3. Patches narrowly, verifies rollout readiness, measures at exact common required load,
     *    evaluates with deterministic SloEvaluator, and commits every candidate & checks DB cancellation immediately.
     * 4. ALWAYS invokes WorkloadControlService.restore(...) in finally in its own committed transaction.
     */
    public SessionView execute(UUID snapshotId, Policy policy, String ownerId,
                               WorkloadPort workloadPort, CandidateEvaluator evaluator,
                               BooleanSupplier cancelSignal, String actor) {
        return execute(snapshotId, policy, ownerId, workloadPort, evaluator, cancelSignal, actor, false, null, null);
    }

    private SessionView execute(UUID snapshotId, Policy policy, String ownerId,
                                WorkloadPort workloadPort, CandidateEvaluator evaluator,
                                BooleanSupplier cancelSignal, String actor,
                                boolean mutationAuthorized, String authorizedUid, String authorizedContainer) {
        var snapshot = snapshots.get(snapshotId);
        var inputs = snapshot.inputs();
        if (inputs.sloPolicy() == null) {
            throw new ExperimentDrafts.Problem(409, "Snapshot lacks an explicit SLO policy for optimization.");
        }

        // Phase 1 (committed BEFORE any cluster mutation): acquire lease, snapshot original fields, insert ACTIVE session.
        record InitialState(UUID sessionId, WorkloadControlService.SessionView wkSession, CandidateSpec baseline) {}
        InitialState init = inTx(() -> {
            var wkSession = workloads.acquireAndSnapshot(inputs.target().id(), ownerId, 600, workloadPort, actor);
            UUID id = UUID.randomUUID();
            var baseline = new CandidateSpec(wkSession.originalFields().replicas(), wkSession.originalFields().cpuRequestMillicores());
            db.update("""
                    INSERT INTO optimization_session
                        (id, snapshot_id, target_id, workload_session_id, status, algorithm_version,
                         policy_json, conclusion, restoration_state, created_by,
                         owner_id, mutation_authorized, authorized_deployment_uid, authorized_container)
                    VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, 'CONTINUE', ?, ?, ?, ?, ?, ?)
                    """, id, snapshotId, inputs.target().id(), wkSession.id(),
                    OptimizationModels.ALGORITHM_VERSION, encode(policy), wkSession.restorationState().name(), actor,
                    ownerId, mutationAuthorized,
                    authorizedUid != null ? authorizedUid : wkSession.workloadUid(),
                    authorizedContainer != null ? authorizedContainer : inputs.target().container());
            db.update("INSERT INTO access_audit(actor, action, object_type, object_id, outcome) VALUES (?, 'OPTIMIZATION_STARTED', 'EXPERIMENT', ?, 'SUCCESS')",
                    actor, id);
            return new InitialState(id, wkSession, baseline);
        });

        UUID sessionId = init.sessionId();
        var wkSession = init.wkSession();
        long fencing = wkSession.fencingGeneration();
        var baseline = init.baseline();

        List<CandidateObservation> observations = new ArrayList<>();
        Decision finalDecision = null;
        String finalStatus = "COMPLETED";

        try {
            while (true) {
                boolean cancelled = (cancelSignal != null && cancelSignal.getAsBoolean()) || isCancelledInDb(sessionId);
                Decision decision = CoordinateSearchOptimizer.decide(policy, baseline, observations, cancelled);
                if (decision.action() == Action.STOP) {
                    finalDecision = decision;
                    if (decision.conclusion() == Conclusion.CANCELLED) finalStatus = "CANCELLED";
                    break;
                }

                CandidateSpec candidate = decision.nextCandidate();
                int candidateIndex = observations.size() + 1;
                ControlledFields desired = ControlledFields.coupled(candidate.replicas(), candidate.cpuMillicores());

                var applyResult = workloads.applyCandidate(wkSession.id(), fencing, desired, workloadPort, actor);
                CandidateObservation obs;
                if (applyResult.mutationState() == MutationState.DRIFT_DETECTED) {
                    obs = new CandidateObservation(candidateIndex, candidate, policy.requiredLoadRate(),
                            false, CandidateVerdict.ROLLOUT_FAILED, null, null, null,
                            decision.reason(), "Workload UID or field drift detected; stopping optimization.");
                    observations.add(obs);
                    inTxVoid(() -> persistCandidate(sessionId, policy, obs));
                    finalDecision = CoordinateSearchOptimizer.decide(policy, baseline, observations, true);
                    finalStatus = "FAILED";
                    break;
                } else if (applyResult.mutationState() != MutationState.APPLIED) {
                    // Rollout failure is NEVER misclassified as an SLO failure!
                    obs = new CandidateObservation(candidateIndex, candidate, policy.requiredLoadRate(),
                            false, CandidateVerdict.ROLLOUT_FAILED, null, null, null,
                            decision.reason(), applyResult.conflictReason());
                } else {
                    MeasurementEvidence evidence = evaluator.measure(candidate, policy.requiredLoadRate());
                    SloVerdict.Evaluation eval = SloEvaluator.evaluate(inputs.sloPolicy(), evidence, ValidityPolicy.defaults());
                    CandidateVerdict verdict = switch (eval.outcome()) {
                        case PASS -> CandidateVerdict.PASS;
                        case FAIL -> CandidateVerdict.FAIL;
                        case INSUFFICIENT_DATA -> CandidateVerdict.INSUFFICIENT_DATA;
                    };
                    obs = new CandidateObservation(
                            candidateIndex,
                            candidate,
                            evidence.requestedLoadRate() == null ? policy.requiredLoadRate() : (int) Math.round(evidence.requestedLoadRate()),
                            true,
                            verdict,
                            eval.selectedLatencyMs(),
                            eval.errorRatio(),
                            evidence.runId(),
                            decision.reason(),
                            eval.summary()
                    );
                }
                observations.add(obs);
                inTxVoid(() -> persistCandidate(sessionId, policy, obs));
            }
        } finally {
            // ALWAYS restore original controlled fields in its own committed transaction on every exit path.
            var restored = workloads.restore(wkSession.id(), fencing, workloadPort, actor);
            final Decision resolvedDecision = finalDecision != null
                    ? finalDecision
                    : CoordinateSearchOptimizer.decide(policy, baseline, observations, true);
            final String resolvedStatus = finalDecision != null ? finalStatus : "FAILED";
            var best = resolvedDecision.bestTested();
            inTxVoid(() -> {
                db.update("""
                        UPDATE optimization_session
                        SET status = ?, conclusion = ?, best_candidate_index = ?, best_allocated_cpu_m = ?,
                            recommended_replicas = ?, recommended_cpu_m = ?, stop_reason = ?,
                            restoration_state = ?, updated_at = CURRENT_TIMESTAMP
                        WHERE id = ?
                        """,
                        resolvedStatus,
                        resolvedDecision.conclusion().name(),
                        best == null ? null : best.observation().candidateIndex(),
                        best == null ? null : best.totalAllocatedCpuMillicores(),
                        best == null ? null : best.observation().spec().replicas(),
                        best == null ? null : best.observation().spec().cpuMillicores(),
                        resolvedDecision.reason(),
                        restored.restorationState().name(),
                        sessionId);
                db.update("INSERT INTO access_audit(actor, action, object_type, object_id, outcome) VALUES (?, 'OPTIMIZATION_FINISHED', 'EXPERIMENT', ?, ?)",
                        actor, sessionId, "COMPLETED".equals(resolvedStatus) ? "SUCCESS" : resolvedStatus);
            });
        }

        return get(sessionId);
    }

    /** Reconciles an orphaned ACTIVE optimization session after restart by restoring its original workload fields. */
    public SessionView reconcileAfterRestart(UUID sessionId, WorkloadPort workloadPort, String actor) {
        var view = get(sessionId);
        if (view.summary().workloadSessionId() == null) return view;
        var wk = workloads.getSession(view.summary().workloadSessionId());
        var restored = workloads.restore(wk.id(), wk.fencingGeneration(), workloadPort, actor);
        inTxVoid(() -> {
            db.update("""
                    UPDATE optimization_session
                    SET status = CASE WHEN status = 'ACTIVE' THEN 'FAILED' ELSE status END,
                        stop_reason = COALESCE(stop_reason, 'Reconciled and restored after controller restart.'),
                        restoration_state = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                    """, restored.restorationState().name(), sessionId);
            db.update("INSERT INTO access_audit(actor, action, object_type, object_id, outcome) VALUES (?, 'OPTIMIZATION_RECONCILED', 'EXPERIMENT', ?, ?)",
                    actor, sessionId, restored.restorationState() == RestorationState.RESTORED ? "SUCCESS" : "PENDING");
        });
        return get(sessionId);
    }

    private boolean isCancelledInDb(UUID sessionId) {
        return Boolean.TRUE.equals(inTx(() -> {
            var rows = db.queryForList("SELECT status FROM optimization_session WHERE id = ?", String.class, sessionId);
            return !rows.isEmpty() && "CANCELLED".equals(rows.getFirst());
        }));
    }

    @Transactional(readOnly = true)
    public SessionView get(UUID sessionId) {
        var rows = db.query("SELECT * FROM optimization_session WHERE id = ?",
                (row, i) -> new Object[]{mapSummary(row), decode(row.getString("policy_json"), Policy.class)}, sessionId);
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
        return new SessionView(summary, policy, candidates, ranked, wk);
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

    @Transactional
    public SessionView stop(UUID sessionId, String actor) {
        var rows = db.queryForList("SELECT status FROM optimization_session WHERE id = ? FOR UPDATE", String.class, sessionId);
        if (rows.isEmpty()) throw new ExperimentDrafts.Problem(404, "Optimization session not found.");
        if ("ACTIVE".equals(rows.getFirst())) {
            db.update("UPDATE optimization_session SET status = 'CANCELLED', conclusion = 'CANCELLED', stop_reason = 'Cancelled by operator.', updated_at = CURRENT_TIMESTAMP WHERE id = ?", sessionId);
            db.update("INSERT INTO access_audit(actor, action, object_type, object_id, outcome) VALUES (?, 'OPTIMIZATION_STOPPED', 'EXPERIMENT', ?, 'SUCCESS')", actor, sessionId);
        }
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
                row.getObject("updated_at", OffsetDateTime.class)
        );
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
