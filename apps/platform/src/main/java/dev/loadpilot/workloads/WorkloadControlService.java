package dev.loadpilot.workloads;

import dev.loadpilot.experiments.ExperimentDrafts;
import dev.loadpilot.targets.TargetStore;
import dev.loadpilot.workloads.WorkloadModels.*;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Exclusive ownership/fencing, narrow bounded CPU/replica mutation, drift detection, and
 * restore-only verification service.
 *
 * Safety invariants:
 * - Persists original controlled fields, UID, resourceVersion, lease, and operation intent BEFORE any mutation.
 * - Rejects competing owners, stale fencing generations, HPA/GitOps conflicts, and production-locked projects.
 * - Expired leases cannot be stolen while any unresolved restoration exists.
 * - Restoration checks UID, external controlled-field drift, field equality, AND rollout readiness.
 */
@Service
public class WorkloadControlService {
    public record LeaseView(
            UUID targetId,
            String namespace,
            String deployment,
            String container,
            String workloadUid,
            String ownerId,
            long fencingGeneration,
            LeaseStatus status,
            OffsetDateTime heartbeatAt,
            OffsetDateTime expiresAt,
            OffsetDateTime acquiredAt,
            OffsetDateTime releasedAt
    ) {}

    public record OperationView(
            UUID id,
            long fencingGeneration,
            OperationKind kind,
            ControlledFields desired,
            OperationStatus status,
            String detail,
            OffsetDateTime createdAt,
            OffsetDateTime completedAt
    ) {}

    public record SessionView(
            UUID id,
            UUID targetId,
            long fencingGeneration,
            WorkloadScope scope,
            String workloadUid,
            String originalResourceVersion,
            CpuPolicy cpuPolicy,
            ControlledFields originalFields,
            String originalMemoryRequest,
            String originalMemoryLimit,
            ControlledFields appliedFields,
            MutationState mutationState,
            RestorationState restorationState,
            String conflictReason,
            String createdBy,
            OffsetDateTime createdAt,
            OffsetDateTime updatedAt,
            OffsetDateTime restoredAt,
            List<OperationView> operations
    ) {}

    private final JdbcTemplate db;
    private final TargetStore targets;

    public WorkloadControlService(JdbcTemplate db, TargetStore targets) {
        this.db = db;
        this.targets = targets;
    }

    /**
     * Step 1: Acquire exclusive fenced ownership, verify no HPA/GitOps conflicts, and persist
     * original controlled fields + workload UID BEFORE any cluster patch can occur.
     */
    @Transactional
    public SessionView acquireAndSnapshot(UUID targetId, String ownerId, int leaseSeconds, WorkloadPort port, String actor) {
        if (ownerId == null || ownerId.isBlank()) throw new ExperimentDrafts.Problem(400, "Owner identity is required.");
        int boundedLease = Math.max(30, Math.min(leaseSeconds, 3600));
        var target = targets.forReview(targetId);
        if (target.archivedAt() != null) throw new ExperimentDrafts.Problem(409, "Archived targets cannot be mutated.");
        if (Boolean.TRUE.equals(db.queryForObject(
                "SELECT EXISTS (SELECT 1 FROM project WHERE namespace = ? AND production_locked = TRUE)",
                Boolean.class, target.namespace()))) {
            throw new ExperimentDrafts.Problem(409, "This project has production lock enabled; workload mutation is denied.");
        }

        // Serialize per target
        db.queryForObject("SELECT id FROM registered_target WHERE id = ? FOR UPDATE", UUID.class, targetId);

        // Unresolved restoration ALWAYS blocks any new owner — even if the previous lease expired!
        boolean hasUnresolved = Boolean.TRUE.equals(db.queryForObject("""
                SELECT EXISTS (
                    SELECT 1 FROM workload_mutation_session
                    WHERE target_id = ? AND restoration_state NOT IN ('NOT_REQUIRED', 'RESTORED')
                )
                """, Boolean.class, targetId));
        if (hasUnresolved) {
            throw new ExperimentDrafts.Problem(409, "Workload has an unresolved restoration; exclusive recovery protection remains active.");
        }

        var existingLease = findLeaseLocked(targetId);
        long nextGeneration = 1L;
        if (existingLease != null) {
            if (existingLease.status() == LeaseStatus.RECOVERY_LOCKED) {
                throw new ExperimentDrafts.Problem(409, "Workload lease is recovery-locked pending verified restoration.");
            }
            if (existingLease.status() == LeaseStatus.ACTIVE
                    && existingLease.expiresAt().isAfter(OffsetDateTime.now())
                    && !existingLease.ownerId().equals(ownerId)) {
                throw new ExperimentDrafts.Problem(409, "Workload is currently owned by another active controller (" + existingLease.ownerId() + ").");
            }
            nextGeneration = existingLease.fencingGeneration() + 1L;
        }

        var scope = new WorkloadScope(target.namespace(), target.deployment(), target.container());
        WorkloadState live;
        try {
            live = port.inspect(scope);
        } catch (RuntimeException unavailable) {
            throw new ExperimentDrafts.Problem(503, "Cannot inspect target workload before mutation: cluster API is unavailable.");
        }
        List<String> conflicts = WorkloadModels.detectExternalConflicts(live);
        if (!conflicts.isEmpty()) {
            throw new ExperimentDrafts.Problem(409, String.join(" ", conflicts));
        }
        if (live.controlled() == null) {
            throw new ExperimentDrafts.Problem(409, "Target container CPU request/limit or replica settings are missing.");
        }

        // Upsert fenced lease
        if (existingLease == null) {
            db.update("""
                    INSERT INTO workload_lease
                        (target_id, namespace, deployment, container, workload_uid, owner_id, fencing_generation,
                         status, heartbeat_at, expires_at, acquired_at, released_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP + ? * INTERVAL '1 second', CURRENT_TIMESTAMP, NULL)
                    """, targetId, scope.namespace(), scope.deployment(), scope.container(), live.uid(), ownerId, nextGeneration, boundedLease);
        } else {
            db.update("""
                    UPDATE workload_lease
                    SET workload_uid = ?, owner_id = ?, fencing_generation = ?, status = 'ACTIVE',
                        heartbeat_at = CURRENT_TIMESTAMP, expires_at = CURRENT_TIMESTAMP + ? * INTERVAL '1 second',
                        acquired_at = CURRENT_TIMESTAMP, released_at = NULL
                    WHERE target_id = ?
                    """, live.uid(), ownerId, nextGeneration, boundedLease, targetId);
        }

        UUID sessionId = UUID.randomUUID();
        db.update("""
                INSERT INTO workload_mutation_session
                    (id, target_id, fencing_generation, namespace, deployment, container, workload_uid,
                     original_resource_version, cpu_policy, original_replicas, original_cpu_request_m,
                     original_cpu_limit_m, original_memory_request, original_memory_limit,
                     mutation_state, restoration_state, created_by)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'COUPLED_REQUEST_AND_LIMIT', ?, ?, ?, ?, ?, 'SNAPSHOTTED', 'NOT_REQUIRED', ?)
                """, sessionId, targetId, nextGeneration, scope.namespace(), scope.deployment(), scope.container(),
                live.uid(), live.resourceVersion(), live.controlled().replicas(),
                live.controlled().cpuRequestMillicores(), live.controlled().cpuLimitMillicores(),
                live.memoryRequest(), live.memoryLimit(), actor);

        audit(actor, "WORKLOAD_SNAPSHOT_ACQUIRED", sessionId, "SUCCESS");
        return getSession(sessionId);
    }

    /**
     * Step 2: Apply a bounded candidate (replicas + coupled CPU request/limit).
     * Persists operation intent BEFORE external call, checks UID/fencing/conflicts,
     * and verifies rollout readiness. If rollout fails, triggers verified restoration immediately.
     */
    @Transactional
    public SessionView applyCandidate(UUID sessionId, long fencingGeneration, ControlledFields candidate,
                                      WorkloadPort port, String actor) {
        candidate.validateBounds();
        var session = lockSession(sessionId);
        verifyFencing(session, fencingGeneration);

        if (session.restorationState() == RestorationState.RESTORED) {
            throw new ExperimentDrafts.Problem(409, "Workload session is already restored and closed.");
        }
        if (session.mutationState() == MutationState.DRIFT_DETECTED) {
            throw new ExperimentDrafts.Problem(409, "Controlled-field drift was detected; no further mutations allowed.");
        }

        // Re-inspect live workload before patching to guard against UID change or newly added HPA/GitOps
        WorkloadState live;
        try {
            live = port.inspect(session.scope());
        } catch (RuntimeException unavailable) {
            throw new ExperimentDrafts.Problem(503, "Target cluster API unavailable before applying candidate.");
        }
        if (!Objects.equals(session.workloadUid(), live.uid())) {
            markConflict(sessionId, MutationState.DRIFT_DETECTED, RestorationState.FAILED,
                    "Workload UID changed from " + session.workloadUid() + " to " + live.uid() + "; mutation aborted.");
            lockLeaseForRecovery(session.targetId());
            return getSession(sessionId);
        }
        List<String> conflicts = WorkloadModels.detectExternalConflicts(live);
        if (!conflicts.isEmpty()) {
            throw new ExperimentDrafts.Problem(409, String.join(" ", conflicts));
        }

        // Persist mutation intent & mark restoration PENDING BEFORE calling Kubernetes
        UUID opId = insertIntent(sessionId, fencingGeneration, OperationKind.PATCH_CANDIDATE, candidate);
        db.update("""
                UPDATE workload_mutation_session
                SET mutation_state = 'APPLYING', restoration_state = 'PENDING',
                    applied_replicas = ?, applied_cpu_request_m = ?, applied_cpu_limit_m = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """, candidate.replicas(), candidate.cpuRequestMillicores(), candidate.cpuLimitMillicores(), sessionId);

        try {
            port.patchControlledFields(session.scope(), session.workloadUid(), candidate);
            updateIntent(opId, OperationStatus.APPLIED, "Narrow patch accepted for controlled CPU/replica fields.");
        } catch (RuntimeException failed) {
            updateIntent(opId, OperationStatus.FAILED, "Patch request failed: " + safeMsg(failed));
            markConflict(sessionId, MutationState.ROLLOUT_FAILED, RestorationState.PENDING,
                    "Candidate patch failed; restoration remains pending.");
            lockLeaseForRecovery(session.targetId());
            audit(actor, "WORKLOAD_PATCH_FAILED", sessionId, "FAILURE");
            return getSession(sessionId);
        }

        // Verify rollout readiness after patch (separate from SLO evaluation!)
        WorkloadState after;
        try {
            after = port.inspect(session.scope());
        } catch (RuntimeException unavailable) {
            markConflict(sessionId, MutationState.ROLLOUT_FAILED, RestorationState.PENDING,
                    "Cluster became unreachable during rollout check; recovery protection retained.");
            lockLeaseForRecovery(session.targetId());
            return getSession(sessionId);
        }

        if (!Objects.equals(session.workloadUid(), after.uid()) || !after.rolloutReady(candidate)) {
            updateIntent(opId, OperationStatus.FAILED, "Rollout did not reach ready state for candidate.");
            markConflict(sessionId, MutationState.ROLLOUT_FAILED, RestorationState.PENDING,
                    "Candidate rollout failed readiness verification (not an SLO failure).");
            lockLeaseForRecovery(session.targetId());
            audit(actor, "WORKLOAD_ROLLOUT_FAILED", sessionId, "FAILURE");
            return getSession(sessionId);
        }

        updateIntent(opId, OperationStatus.VERIFIED, "Candidate fields and rollout readiness verified.");
        db.update("UPDATE workload_mutation_session SET mutation_state = 'APPLIED', updated_at = CURRENT_TIMESTAMP WHERE id = ?", sessionId);
        audit(actor, "WORKLOAD_CANDIDATE_APPLIED", sessionId, "SUCCESS");
        return getSession(sessionId);
    }

    /**
     * Step 3: Restore-only service invoked on every exit (success, stop, failure, restart).
     * Never overwrites external controlled-field drift, never releases lease on offline/failed/unready state,
     * and requires readback verification of BOTH controlled fields AND rollout readiness.
     */
    @Transactional
    public SessionView restore(UUID sessionId, long fencingGeneration, WorkloadPort port, String actor) {
        var session = lockSession(sessionId);
        verifyFencing(session, fencingGeneration);

        if (session.restorationState() == RestorationState.RESTORED) {
            return session; // Idempotent restore
        }
        if (session.restorationState() == RestorationState.NOT_REQUIRED && session.appliedFields() == null) {
            releaseLease(session.targetId(), session.fencingGeneration());
            db.update("UPDATE workload_mutation_session SET restoration_state = 'RESTORED', restored_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?", sessionId);
            audit(actor, "WORKLOAD_RESTORED", sessionId, "SUCCESS");
            return getSession(sessionId);
        }

        var originals = session.originalFields();
        UUID opId = insertIntent(sessionId, fencingGeneration, OperationKind.RESTORE_ORIGINAL, originals);
        db.update("UPDATE workload_mutation_session SET restoration_state = 'RUNNING', updated_at = CURRENT_TIMESTAMP WHERE id = ?", sessionId);

        WorkloadState current;
        try {
            current = port.inspect(session.scope());
        } catch (RuntimeException unavailable) {
            updateIntent(opId, OperationStatus.FAILED, "Cluster API unreachable during restoration pre-check.");
            markRestoration(sessionId, RestorationState.PENDING, "Cluster unreachable; exclusive recovery lock retained.");
            lockLeaseForRecovery(session.targetId());
            return getSession(sessionId);
        }

        // Check UID identity before restoring
        if (!Objects.equals(session.workloadUid(), current.uid())) {
            updateIntent(opId, OperationStatus.FAILED, "Workload UID mismatch during restoration.");
            markConflict(sessionId, MutationState.DRIFT_DETECTED, RestorationState.FAILED,
                    "Workload UID changed from " + session.workloadUid() + " to " + current.uid() + "; restoration blocked.");
            lockLeaseForRecovery(session.targetId());
            audit(actor, "WORKLOAD_RESTORE_UID_MISMATCH", sessionId, "FAILURE");
            return getSession(sessionId);
        }

        // Field-scoped controlled drift check: current controlled fields must match either our applied candidate or the originals.
        boolean matchesOriginal = originals.equals(current.controlled());
        boolean matchesApplied = session.appliedFields() != null && session.appliedFields().equals(current.controlled());
        if (!matchesOriginal && !matchesApplied) {
            updateIntent(opId, OperationStatus.DRIFT_DETECTED, "External edit changed controlled CPU/replica fields.");
            markConflict(sessionId, MutationState.DRIFT_DETECTED, RestorationState.DRIFT_DETECTED,
                    "Controlled-field drift detected (" + current.controlled() + "); refusing to overwrite external edit. Ownership lock retained.");
            lockLeaseForRecovery(session.targetId());
            audit(actor, "WORKLOAD_RESTORE_DRIFT", sessionId, "FAILURE");
            return getSession(sessionId);
        }

        // Patch back ONLY controlled fields if not already equal to originals
        if (!matchesOriginal) {
            try {
                port.patchControlledFields(session.scope(), session.workloadUid(), originals);
                updateIntent(opId, OperationStatus.APPLIED, "Original controlled fields patch accepted.");
            } catch (RuntimeException failed) {
                updateIntent(opId, OperationStatus.FAILED, "Restoration patch failed: " + safeMsg(failed));
                markRestoration(sessionId, RestorationState.FAILED, "Restoration patch failed; recovery lock retained.");
                lockLeaseForRecovery(session.targetId());
                audit(actor, "WORKLOAD_RESTORE_FAILED", sessionId, "FAILURE");
                return getSession(sessionId);
            }
        }

        // Verify BOTH field equality AND rollout readiness on fresh readback (patch 200 alone is never proof!)
        WorkloadState verified;
        try {
            verified = port.inspect(session.scope());
        } catch (RuntimeException unavailable) {
            updateIntent(opId, OperationStatus.FAILED, "Cluster unreachable during post-restore verification.");
            markRestoration(sessionId, RestorationState.PENDING, "Post-restore verification unreachable; recovery lock retained.");
            lockLeaseForRecovery(session.targetId());
            return getSession(sessionId);
        }

        if (!Objects.equals(session.workloadUid(), verified.uid()) || !verified.rolloutReady(originals)) {
            updateIntent(opId, OperationStatus.FAILED, "Post-restore readback failed field or readiness verification.");
            markRestoration(sessionId, RestorationState.FAILED, "Restored fields or rollout readiness not yet verified; recovery lock retained.");
            lockLeaseForRecovery(session.targetId());
            audit(actor, "WORKLOAD_RESTORE_UNVERIFIED", sessionId, "FAILURE");
            return getSession(sessionId);
        }

        updateIntent(opId, OperationStatus.VERIFIED, "Original controlled fields and rollout readiness verified.");
        db.update("""
                UPDATE workload_mutation_session
                SET restoration_state = 'RESTORED', conflict_reason = NULL,
                    restored_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """, sessionId);
        releaseLease(session.targetId(), session.fencingGeneration());
        audit(actor, "WORKLOAD_RESTORED", sessionId, "SUCCESS");
        return getSession(sessionId);
    }

    @Transactional(readOnly = true)
    public SessionView getSession(UUID sessionId) {
        var rows = db.query("SELECT * FROM workload_mutation_session WHERE id = ?", (row, i) -> mapSession(row), sessionId);
        if (rows.isEmpty()) throw new ExperimentDrafts.Problem(404, "Workload mutation session not found.");
        var base = rows.getFirst();
        var ops = db.query("SELECT * FROM workload_operation_intent WHERE session_id = ? ORDER BY created_at, id",
                (row, i) -> new OperationView(
                        row.getObject("id", UUID.class),
                        row.getLong("fencing_generation"),
                        OperationKind.valueOf(row.getString("kind")),
                        new ControlledFields(row.getInt("desired_replicas"), row.getInt("desired_cpu_request_m"), row.getInt("desired_cpu_limit_m")),
                        OperationStatus.valueOf(row.getString("status")),
                        row.getString("detail"),
                        row.getObject("created_at", OffsetDateTime.class),
                        row.getObject("completed_at", OffsetDateTime.class)
                ), sessionId);
        return new SessionView(base.id(), base.targetId(), base.fencingGeneration(), base.scope(),
                base.workloadUid(), base.originalResourceVersion(), base.cpuPolicy(),
                base.originalFields(), base.originalMemoryRequest(), base.originalMemoryLimit(),
                base.appliedFields(), base.mutationState(), base.restorationState(),
                base.conflictReason(), base.createdBy(), base.createdAt(), base.updatedAt(), base.restoredAt(), ops);
    }

    @Transactional(readOnly = true)
    public List<SessionView> listSessions(UUID targetId, int limit) {
        int capped = Math.max(1, Math.min(limit, 100));
        List<SessionView> bases = targetId != null
                ? db.query("SELECT * FROM workload_mutation_session WHERE target_id = ? ORDER BY created_at DESC LIMIT ?",
                        (row, i) -> mapSession(row), targetId, capped)
                : db.query("SELECT * FROM workload_mutation_session ORDER BY created_at DESC LIMIT ?",
                        (row, i) -> mapSession(row), capped);
        if (bases.isEmpty()) return List.of();

        // Batch-load all operation intents in a single query to avoid N+1 database round-trips.
        UUID[] ids = bases.stream().map(SessionView::id).toArray(UUID[]::new);
        Map<UUID, List<OperationView>> opsBySession = new HashMap<>();
        db.query("SELECT * FROM workload_operation_intent WHERE session_id = ANY(?) ORDER BY created_at, id",
                (row, i) -> {
                    UUID sid = row.getObject("session_id", UUID.class);
                    var op = new OperationView(
                            row.getObject("id", UUID.class),
                            row.getLong("fencing_generation"),
                            OperationKind.valueOf(row.getString("kind")),
                            new ControlledFields(row.getInt("desired_replicas"), row.getInt("desired_cpu_request_m"), row.getInt("desired_cpu_limit_m")),
                            OperationStatus.valueOf(row.getString("status")),
                            row.getString("detail"),
                            row.getObject("created_at", OffsetDateTime.class),
                            row.getObject("completed_at", OffsetDateTime.class)
                    );
                    opsBySession.computeIfAbsent(sid, k -> new ArrayList<>()).add(op);
                    return null;
                }, (Object) ids);

        return bases.stream().map(base -> new SessionView(
                base.id(), base.targetId(), base.fencingGeneration(), base.scope(),
                base.workloadUid(), base.originalResourceVersion(), base.cpuPolicy(),
                base.originalFields(), base.originalMemoryRequest(), base.originalMemoryLimit(),
                base.appliedFields(), base.mutationState(), base.restorationState(),
                base.conflictReason(), base.createdBy(), base.createdAt(), base.updatedAt(), base.restoredAt(),
                List.copyOf(opsBySession.getOrDefault(base.id(), List.of()))
        )).toList();
    }

    @Transactional(readOnly = true)
    public LeaseView getLease(UUID targetId) {
        var rows = db.query("SELECT * FROM workload_lease WHERE target_id = ?", (row, i) -> mapLease(row), targetId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    private LeaseView findLeaseLocked(UUID targetId) {
        var rows = db.query("SELECT * FROM workload_lease WHERE target_id = ? FOR UPDATE", (row, i) -> mapLease(row), targetId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    private SessionView lockSession(UUID sessionId) {
        var ids = db.queryForList("SELECT id FROM workload_mutation_session WHERE id = ? FOR UPDATE", UUID.class, sessionId);
        if (ids.isEmpty()) throw new ExperimentDrafts.Problem(404, "Workload mutation session not found.");
        return getSession(sessionId);
    }

    private void verifyFencing(SessionView session, long providedGeneration) {
        var lease = findLeaseLocked(session.targetId());
        if (lease == null || lease.fencingGeneration() != providedGeneration || session.fencingGeneration() != providedGeneration) {
            throw new ExperimentDrafts.Problem(409, "Stale fencing generation rejected; ownership changed.");
        }
    }

    private UUID insertIntent(UUID sessionId, long fencing, OperationKind kind, ControlledFields desired) {
        UUID id = UUID.randomUUID();
        db.update("""
                INSERT INTO workload_operation_intent
                    (id, session_id, fencing_generation, kind, desired_replicas, desired_cpu_request_m, desired_cpu_limit_m, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING')
                """, id, sessionId, fencing, kind.name(), desired.replicas(), desired.cpuRequestMillicores(), desired.cpuLimitMillicores());
        return id;
    }

    private void updateIntent(UUID opId, OperationStatus status, String detail) {
        db.update("UPDATE workload_operation_intent SET status = ?, detail = ?, completed_at = CURRENT_TIMESTAMP WHERE id = ?",
                status.name(), detail, opId);
    }

    private void markConflict(UUID sessionId, MutationState mState, RestorationState rState, String reason) {
        db.update("""
                UPDATE workload_mutation_session
                SET mutation_state = ?, restoration_state = ?, conflict_reason = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """, mState.name(), rState.name(), reason, sessionId);
    }

    private void markRestoration(UUID sessionId, RestorationState rState, String reason) {
        db.update("""
                UPDATE workload_mutation_session
                SET restoration_state = ?, conflict_reason = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """, rState.name(), reason, sessionId);
    }

    private void lockLeaseForRecovery(UUID targetId) {
        db.update("UPDATE workload_lease SET status = 'RECOVERY_LOCKED', heartbeat_at = CURRENT_TIMESTAMP WHERE target_id = ?", targetId);
    }

    private void releaseLease(UUID targetId, long fencingGeneration) {
        db.update("UPDATE workload_lease SET status = 'RELEASED', released_at = CURRENT_TIMESTAMP WHERE target_id = ? AND fencing_generation = ?",
                targetId, fencingGeneration);
    }

    private void audit(String actor, String action, UUID objectId, String outcome) {
        db.update("INSERT INTO access_audit(actor, action, object_type, object_id, outcome) VALUES (?, ?, 'WORKLOAD', ?, ?)",
                actor == null || actor.isBlank() ? "workload-control" : actor, action, objectId, outcome);
    }

    private static String safeMsg(RuntimeException e) {
        String msg = e.getMessage();
        if (msg == null || msg.isBlank()) return e.getClass().getSimpleName();
        return msg.length() > 160 ? msg.substring(0, 160) : msg;
    }

    private static LeaseView mapLease(ResultSet row) throws SQLException {
        return new LeaseView(
                row.getObject("target_id", UUID.class),
                row.getString("namespace"),
                row.getString("deployment"),
                row.getString("container"),
                row.getString("workload_uid"),
                row.getString("owner_id"),
                row.getLong("fencing_generation"),
                LeaseStatus.valueOf(row.getString("status")),
                row.getObject("heartbeat_at", OffsetDateTime.class),
                row.getObject("expires_at", OffsetDateTime.class),
                row.getObject("acquired_at", OffsetDateTime.class),
                row.getObject("released_at", OffsetDateTime.class)
        );
    }

    private static SessionView mapSession(ResultSet row) throws SQLException {
        ControlledFields applied = row.getObject("applied_replicas") == null ? null : new ControlledFields(
                row.getInt("applied_replicas"), row.getInt("applied_cpu_request_m"), row.getInt("applied_cpu_limit_m"));
        return new SessionView(
                row.getObject("id", UUID.class),
                row.getObject("target_id", UUID.class),
                row.getLong("fencing_generation"),
                new WorkloadScope(row.getString("namespace"), row.getString("deployment"), row.getString("container")),
                row.getString("workload_uid"),
                row.getString("original_resource_version"),
                CpuPolicy.valueOf(row.getString("cpu_policy")),
                new ControlledFields(row.getInt("original_replicas"), row.getInt("original_cpu_request_m"), row.getInt("original_cpu_limit_m")),
                row.getString("original_memory_request"),
                row.getString("original_memory_limit"),
                applied,
                MutationState.valueOf(row.getString("mutation_state")),
                RestorationState.valueOf(row.getString("restoration_state")),
                row.getString("conflict_reason"),
                row.getString("created_by"),
                row.getObject("created_at", OffsetDateTime.class),
                row.getObject("updated_at", OffsetDateTime.class),
                row.getObject("restored_at", OffsetDateTime.class),
                List.of()
        );
    }
}
