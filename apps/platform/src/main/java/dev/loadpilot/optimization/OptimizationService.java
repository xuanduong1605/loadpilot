package dev.loadpilot.optimization;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.experiments.*;
import dev.loadpilot.measurements.*;
import dev.loadpilot.optimization.OptimizationModels.*;
import dev.loadpilot.workloads.*;
import dev.loadpilot.workloads.WorkloadModels.*;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.*;
import java.util.function.BooleanSupplier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Coordinates the bounded test-optimize-retest loop (F-007 & F-008) over a single shared
 * workload control, measurement, and deterministic SLO evaluation pipeline.
 * Restores original controlled fields in a finally block on completion, cancellation, drift, or failure.
 * Note: HTTP endpoints currently expose read/stop operations; live cluster async start wiring is deferred
 * until scoped target-namespace Deployment patch RBAC is provisioned.
 */
@Service
public class OptimizationService {
    /** Evaluates one applied candidate at the exact required load and returns scoped measurement evidence. */
    @FunctionalInterface
    public interface CandidateEvaluator {
        MeasurementEvidence measure(CandidateSpec candidate, int requiredLoadRate);
    }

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

    public OptimizationService(JdbcTemplate db, ExperimentSnapshots.Store snapshots,
                               WorkloadControlService workloads, ObjectMapper json) {
        this.db = db;
        this.snapshots = snapshots;
        this.workloads = workloads;
        this.json = json;
    }

    /**
     * Executes a complete coordinated optimization loop:
     * 1. Acquires exclusive workload lease and snapshots original CPU/replicas BEFORE any mutation.
     * 2. Generates bounded deduplicated candidates with CoordinateSearchOptimizer.
     * 3. Patches narrowly, verifies rollout readiness, measures at exact common required load,
     *    evaluates with deterministic SloEvaluator, and persists every candidate & ranking.
     * 4. ALWAYS invokes WorkloadControlService.restore(...) in finally so original fields
     *    are restored and verified on every exit path.
     */
    @Transactional
    public SessionView execute(UUID snapshotId, Policy policy, String ownerId,
                               WorkloadPort workloadPort, CandidateEvaluator evaluator,
                               BooleanSupplier cancelSignal, String actor) {
        var snapshot = snapshots.get(snapshotId);
        var inputs = snapshot.inputs();
        if (inputs.sloPolicy() == null) {
            throw new ExperimentDrafts.Problem(409, "Snapshot lacks an explicit SLO policy for optimization.");
        }

        // Acquire exclusive ownership and persist original controlled fields BEFORE any mutation
        var wkSession = workloads.acquireAndSnapshot(inputs.target().id(), ownerId, 600, workloadPort, actor);
        long fencing = wkSession.fencingGeneration();
        UUID sessionId = UUID.randomUUID();
        var baseline = new CandidateSpec(wkSession.originalFields().replicas(), wkSession.originalFields().cpuRequestMillicores());

        db.update("""
                INSERT INTO optimization_session
                    (id, snapshot_id, target_id, workload_session_id, status, algorithm_version,
                     policy_json, conclusion, restoration_state, created_by)
                VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, 'CONTINUE', ?, ?)
                """, sessionId, snapshotId, inputs.target().id(), wkSession.id(),
                OptimizationModels.ALGORITHM_VERSION, encode(policy), wkSession.restorationState().name(), actor);
        db.update("INSERT INTO access_audit(actor, action, object_type, object_id, outcome) VALUES (?, 'OPTIMIZATION_STARTED', 'EXPERIMENT', ?, 'SUCCESS')",
                actor, sessionId);

        List<CandidateObservation> observations = new ArrayList<>();
        Decision finalDecision = null;
        String finalStatus = "COMPLETED";

        try {
            while (true) {
                boolean cancelled = cancelSignal != null && cancelSignal.getAsBoolean();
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
                    persistCandidate(sessionId, policy, obs);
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
                persistCandidate(sessionId, policy, obs);
            }
        } finally {
            // ALWAYS restore original controlled fields on every exit path (success, stop, drift, failure)
            var restored = workloads.restore(wkSession.id(), fencing, workloadPort, actor);
            if (finalDecision == null) {
                finalDecision = CoordinateSearchOptimizer.decide(policy, baseline, observations, true);
                finalStatus = "FAILED";
            }
            var best = finalDecision.bestTested();
            db.update("""
                    UPDATE optimization_session
                    SET status = ?, conclusion = ?, best_candidate_index = ?, best_allocated_cpu_m = ?,
                        recommended_replicas = ?, recommended_cpu_m = ?, stop_reason = ?,
                        restoration_state = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                    """,
                    finalStatus,
                    finalDecision.conclusion().name(),
                    best == null ? null : best.observation().candidateIndex(),
                    best == null ? null : best.totalAllocatedCpuMillicores(),
                    best == null ? null : best.observation().spec().replicas(),
                    best == null ? null : best.observation().spec().cpuMillicores(),
                    finalDecision.reason(),
                    restored.restorationState().name(),
                    sessionId);
            db.update("INSERT INTO access_audit(actor, action, object_type, object_id, outcome) VALUES (?, 'OPTIMIZATION_FINISHED', 'EXPERIMENT', ?, ?)",
                    actor, sessionId, "COMPLETED".equals(finalStatus) ? "SUCCESS" : finalStatus);
        }

        return get(sessionId);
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
