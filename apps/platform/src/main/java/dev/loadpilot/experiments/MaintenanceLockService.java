package dev.loadpilot.experiments;

import java.time.OffsetDateTime;
import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Atomic durable maintenance/deployment lock and startup reconciliation service (Stages 8 & 16).
 *
 * Mutual exclusion guarantee:
 * - Acquiring the maintenance lock atomically checks for active/unresolved runs and workload leases;
 *   if any exist, maintenance lock acquisition is denied (409).
 * - RunIntents.reserve() takes a row lock on platform_maintenance_lock; an active maintenance lock
 *   atomically blocks any new experiment start (409).
 */
@Service
public class MaintenanceLockService {
    public record LockState(
            boolean locked,
            String ownerId,
            String reason,
            OffsetDateTime acquiredAt,
            OffsetDateTime expiresAt,
            int activeRuns,
            int unresolvedWorkloads
    ) {}

    public record ReconciliationReport(
            int nonTerminalRuns,
            int unresolvedWorkloadSessions,
            int leasesLockedForRecovery,
            boolean safeForNewStarts
    ) {}

    private final JdbcTemplate db;

    public MaintenanceLockService(JdbcTemplate db) {
        this.db = db;
    }

    private record LockRow(boolean locked, String ownerId, String reason, OffsetDateTime acquiredAt, OffsetDateTime expiresAt) {}

    private LockRow readRow(boolean forUpdate) {
        String sql = "SELECT locked, owner_id, reason, acquired_at, expires_at FROM platform_maintenance_lock WHERE lock_name = 'PRIMARY'"
                + (forUpdate ? " FOR UPDATE" : "");
        return db.queryForObject(sql, (row, idx) -> new LockRow(
                row.getBoolean("locked"),
                row.getString("owner_id"),
                row.getString("reason"),
                row.getObject("acquired_at", OffsetDateTime.class),
                row.getObject("expires_at", OffsetDateTime.class)));
    }

    @Transactional(readOnly = true)
    public LockState status() {
        var row = readRow(false);
        boolean locked = row.locked();
        if (locked && row.expiresAt() != null && row.expiresAt().isBefore(OffsetDateTime.now())) {
            locked = false;
        }
        return new LockState(
                locked,
                locked ? row.ownerId() : null,
                locked ? row.reason() : null,
                locked ? row.acquiredAt() : null,
                locked ? row.expiresAt() : null,
                countActiveOrUnresolvedRuns(),
                countUnresolvedWorkloads()
        );
    }

    @Transactional
    public LockState acquire(String ownerId, String reason, int ttlSeconds, String actor) {
        if (ownerId == null || ownerId.isBlank()) throw new ExperimentDrafts.Problem(400, "Maintenance owner identity is required.");
        int boundedTtl = Math.max(30, Math.min(ttlSeconds, 3600));

        // Lock single primary maintenance row exclusively
        var row = readRow(true);
        if (row.locked() && (row.expiresAt() == null || row.expiresAt().isAfter(OffsetDateTime.now())) && !ownerId.equals(row.ownerId())) {
            throw new ExperimentDrafts.Problem(409, "Maintenance lock is already held by " + row.ownerId() + ".");
        }

        int activeRuns = countActiveOrUnresolvedRuns();
        int unresolvedWorkloads = countUnresolvedWorkloads();
        if (activeRuns > 0 || unresolvedWorkloads > 0) {
            throw new ExperimentDrafts.Problem(409, "Cannot acquire maintenance lock while "
                    + activeRuns + " active/unresolved run(s) and " + unresolvedWorkloads + " unresolved workload restoration(s) exist.");
        }

        db.update("""
                UPDATE platform_maintenance_lock
                SET locked = TRUE, owner_id = ?, reason = ?, acquired_at = CURRENT_TIMESTAMP,
                    expires_at = CURRENT_TIMESTAMP + ? * INTERVAL '1 second', updated_at = CURRENT_TIMESTAMP
                WHERE lock_name = 'PRIMARY'
                """, ownerId.trim(), reason == null || reason.isBlank() ? "Scheduled deployment or maintenance" : reason.trim(), boundedTtl);
        db.update("INSERT INTO access_audit(actor, action, object_type, object_id, outcome) VALUES (?, 'MAINTENANCE_LOCK_ACQUIRED', 'SYSTEM', ?, 'SUCCESS')",
                actor, UUID.randomUUID());
        return status();
    }

    @Transactional
    public LockState release(String ownerId, String actor) {
        var row = readRow(true);
        if (row.locked() && ownerId != null && !ownerId.isBlank() && !ownerId.equals(row.ownerId())) {
            throw new ExperimentDrafts.Problem(409, "Maintenance lock is held by a different owner (" + row.ownerId() + ").");
        }
        db.update("""
                UPDATE platform_maintenance_lock
                SET locked = FALSE, owner_id = NULL, reason = NULL, acquired_at = NULL, expires_at = NULL, updated_at = CURRENT_TIMESTAMP
                WHERE lock_name = 'PRIMARY'
                """);
        db.update("INSERT INTO access_audit(actor, action, object_type, object_id, outcome) VALUES (?, 'MAINTENANCE_LOCK_RELEASED', 'SYSTEM', ?, 'SUCCESS')",
                actor, UUID.randomUUID());
        return status();
    }

    /**
     * Startup / post-outage reconciliation: detects non-terminal runs and unresolved workload
     * mutations, elevating any orphaned ACTIVE workload leases into RECOVERY_LOCKED before
     * allowing new scheduling.
     */
    @Transactional
    public ReconciliationReport reconcileOnStartup() {
        int nonTerminal = countActiveOrUnresolvedRuns();
        int unresolvedWorkloads = countUnresolvedWorkloads();
        int lockedForRecovery = db.update("""
                UPDATE workload_lease wl
                SET status = 'RECOVERY_LOCKED', heartbeat_at = CURRENT_TIMESTAMP
                WHERE wl.status = 'ACTIVE'
                  AND EXISTS (
                      SELECT 1 FROM workload_mutation_session wm
                      WHERE wm.target_id = wl.target_id AND wm.restoration_state NOT IN ('NOT_REQUIRED', 'RESTORED')
                  )
                """);
        return new ReconciliationReport(nonTerminal, unresolvedWorkloads, lockedForRecovery,
                nonTerminal == 0 && unresolvedWorkloads == 0);
    }

    private int countActiveOrUnresolvedRuns() {
        return Objects.requireNonNullElse(db.queryForObject("""
                SELECT count(*) FROM experiment_run r
                WHERE r.status IN ('QUEUED', 'SUBMITTING', 'RUNNING', 'STOPPING', 'RECOVERY_REQUIRED')
                   OR %s
                """.formatted(WorkerRecoveryStore.UNVERIFIED_RESOURCES), Integer.class), 0);
    }

    private int countUnresolvedWorkloads() {
        return Objects.requireNonNullElse(db.queryForObject("""
                SELECT count(*) FROM workload_mutation_session
                WHERE restoration_state NOT IN ('NOT_REQUIRED', 'RESTORED')
                """, Integer.class), 0);
    }
}
