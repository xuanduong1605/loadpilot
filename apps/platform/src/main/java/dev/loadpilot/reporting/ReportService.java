package dev.loadpilot.reporting;

import com.fasterxml.jackson.databind.*;
import dev.loadpilot.experiments.*;
import dev.loadpilot.integrations.k6.K6PlanEnvelope;
import dev.loadpilot.measurements.*;
import dev.loadpilot.reporting.ReportModels.*;
import dev.loadpilot.workloads.WorkloadControlService;
import dev.loadpilot.workloads.WorkloadModels.RestorationState;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.*;
import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Generates, verifies, and exports immutable report snapshots, checks run compatibility,
 * and applies evidence-safe retention without deleting active/recovery or report-referenced records.
 */
@Service
public class ReportService {
    public record SavedReport(
            UUID id,
            UUID runId,
            UUID snapshotId,
            String schemaVersion,
            ReportDocument document,
            String sha256,
            String createdBy,
            OffsetDateTime createdAt
    ) {}

    public record ReportSummary(
            UUID id,
            UUID runId,
            UUID snapshotId,
            String schemaVersion,
            String sha256,
            String createdBy,
            OffsetDateTime createdAt,
            String executionStatus,
            String sloVerdict,
            String captureState
    ) {}

    private final JdbcTemplate db;
    private final RunIntents runs;
    private final ExperimentSnapshots.Store snapshots;
    private final RunResults results;
    private final MeasurementService measurements;
    private final WorkloadControlService workloads;
    private final ObjectMapper canonical;

    public ReportService(JdbcTemplate db, RunIntents runs, ExperimentSnapshots.Store snapshots,
                         RunResults results, MeasurementService measurements,
                         WorkloadControlService workloads, ObjectMapper json) {
        this.db = db;
        this.runs = runs;
        this.snapshots = snapshots;
        this.results = results;
        this.measurements = measurements;
        this.workloads = workloads;
        this.canonical = json.copy()
                .setConfig(json.getSerializationConfig().with(MapperFeature.SORT_PROPERTIES_ALPHABETICALLY))
                .enable(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS);
    }

    @Transactional
    public SavedReport createSnapshot(UUID runId, String actor) {
        var run = runs.get(runId);
        var snap = snapshots.get(run.snapshotId());
        var inputs = snap.inputs();
        var savedResult = results.saved(runId);
        var verdict = measurements.find(runId);
        // Attach a workload session only when it is unresolved or was created at/after this run,
        // avoiding false attribution of older completed workload sessions to an unrelated run.
        OffsetDateTime runCreatedAt = db.queryForObject(
                "SELECT created_at FROM experiment_run WHERE id = ?", OffsetDateTime.class, runId);
        var wkIds = db.queryForList("""
                SELECT o.workload_session_id FROM optimization_trial t JOIN optimization_session o ON o.id = t.session_id WHERE t.run_id = ?
                """, UUID.class, runId);
        if (wkIds.isEmpty()) wkIds = db.queryForList("""
                SELECT id FROM workload_mutation_session
                WHERE target_id = ?
                  AND (restoration_state NOT IN ('NOT_REQUIRED', 'RESTORED') OR created_at >= ?)
                ORDER BY CASE WHEN restoration_state NOT IN ('NOT_REQUIRED', 'RESTORED') THEN 0 ELSE 1 END, created_at DESC
                LIMIT 1
                """, UUID.class, run.targetId(), runCreatedAt);
        var wk = wkIds.isEmpty() ? null : workloads.getSession(wkIds.getFirst());

        List<String> limitations = new ArrayList<>();
        if (verdict == null && "EVALUATING".equals(run.verdict())) {
            limitations.add("Interim snapshot. Measurement collection is still in progress. Export a new snapshot after evaluation.");
        } else if (verdict == null) {
            limitations.add("SLO verdict is UNEVALUATED; execution completion does not imply SLO pass.");
        } else if (!verdict.evaluation().validity().valid()) {
            limitations.add("Mandatory evidence validity gate was not satisfied; verdict is INSUFFICIENT_DATA.");
        }
        if (savedResult == null || savedResult.evidence().summary() == null) {
            limitations.add("Whole-run k6 terminal summary is unavailable or incomplete.");
        }
        if (wk != null && wk.restorationState() != RestorationState.RESTORED
                && wk.restorationState() != RestorationState.NOT_REQUIRED) {
            limitations.add("Workload restoration is unresolved (" + wk.restorationState().name() + "); ownership lock remains active.");
        }
        limitations.add("Historical snapshot is immutable; subsequent target or script edits do not alter this report.");

        Double achievedRate = verdict != null ? verdict.evidence().achievedLoadRate() : null;
        var summary = savedResult != null && savedResult.evidence() != null ? savedResult.evidence().summary() : null;
        String measurementScope = verdict != null ? verdict.evidence().scope()
                : (summary != null ? savedResult.evidence().scope() : null);
        Long totalReqs = verdict != null ? verdict.evidence().totalRequests()
                : (summary != null ? summary.httpRequests() : null);
        Long failedReqs = verdict != null ? verdict.evidence().failedRequests() : null;
        Double totalRps = verdict != null ? verdict.evaluation().totalThroughputRps()
                : (summary != null && summary.httpRequests() != null && summary.durationMs() != null && summary.durationMs() > 0
                    ? summary.httpRequests() / (summary.durationMs() / 1000.0) : null);
        Double successRps = verdict != null ? verdict.evaluation().successfulThroughputRps() : null;
        Double p90 = verdict != null ? verdict.evidence().p90LatencyMs()
                : (summary != null && summary.httpDurationMs() != null ? summary.httpDurationMs().p90() : null);
        Double p95 = verdict != null ? verdict.evidence().p95LatencyMs()
                : (summary != null && summary.httpDurationMs() != null ? summary.httpDurationMs().p95() : null);
        Double p99 = verdict != null ? verdict.evidence().p99LatencyMs()
                : (summary != null && summary.httpDurationMs() != null ? summary.httpDurationMs().p99() : null);
        Double errRatio = verdict != null ? verdict.evaluation().errorRatio()
                : (summary != null ? summary.k6HttpFailureRate() : null);
        Long iterations = verdict != null ? verdict.evidence().iterations()
                : (summary != null ? summary.iterations() : null);
        Long droppedIterations = verdict != null ? verdict.evidence().droppedIterations()
                : (summary != null ? summary.droppedIterations() : null);
        Long checksPassed = verdict != null ? verdict.evidence().checksPassed() : null;
        Long checksFailed = verdict != null ? verdict.evidence().checksFailed() : null;

        UUID reportId = UUID.randomUUID();
        var doc = new ReportDocument(
                reportId,
                ReportModels.SCHEMA_VERSION,
                Instant.now(),
                actor,
                run.id(),
                run.attemptId(),
                run.shardId(),
                snap.id(),
                snap.sha256(),
                inputs.target().name(),
                inputs.target().environment(),
                inputs.target().namespace(),
                inputs.target().deployment(),
                inputs.target().container(),
                inputs.scenario().script().name(),
                inputs.scenario().script().version(),
                inputs.scenario().script().sha256(),
                inputs.mode(),
                inputs.loadUnit(),
                inputs.measurementRate(),
                achievedRate,
                inputs.settings().warmupSeconds(),
                inputs.measurementSeconds(),
                run.status().name(),
                verdict == null ? run.verdict() : verdict.outcome().name(),
                wk == null ? "NOT_REQUIRED" : wk.restorationState().name(),
                totalReqs,
                failedReqs,
                totalRps,
                successRps,
                p95,
                errRatio,
                verdict == null ? List.of() : verdict.evaluation().validity().reasons(),
                verdict == null ? List.of() : verdict.evaluation().conditions(),
                List.copyOf(limitations),
                measurementScope,
                p90,
                p99,
                iterations,
                droppedIterations,
                checksPassed,
                checksFailed,
                verdict == null ? null : verdict.evidence().generatorHealth(),
                verdict == null ? null : verdict.evidence().endpoints()
        );

        String encoded = encode(doc);
        String sha256 = K6PlanEnvelope.hash(encoded);
        db.update("""
                INSERT INTO report_snapshot
                    (id, run_id, snapshot_id, verdict_id, workload_session_id, schema_version, report_json, sha256, created_by)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """, reportId, run.id(), snap.id(), verdict == null ? null : verdict.id(),
                wk == null ? null : wk.id(), ReportModels.SCHEMA_VERSION, encoded, sha256, actor);
        db.update("INSERT INTO access_audit(actor, action, object_type, object_id, outcome) VALUES (?, 'REPORT_SNAPSHOT_CREATED', 'EXPERIMENT', ?, 'SUCCESS')",
                actor, reportId);
        return get(reportId);
    }

    @Transactional(readOnly = true)
    public SavedReport get(UUID reportId) {
        var rows = db.query("SELECT * FROM report_snapshot WHERE id = ?",
                (row, i) -> verify(
                        row.getObject("id", UUID.class),
                        row.getObject("run_id", UUID.class),
                        row.getObject("snapshot_id", UUID.class),
                        row.getString("schema_version"),
                        row.getString("report_json"),
                        row.getString("sha256"),
                        row.getString("created_by"),
                        row.getObject("created_at", OffsetDateTime.class)),
                reportId);
        if (rows.isEmpty()) throw new ExperimentDrafts.Problem(404, "Report snapshot not found.");
        return rows.getFirst();
    }

    @Transactional(readOnly = true)
    public List<ReportSummary> list(UUID runId, int limit) {
        int capped = Math.max(1, Math.min(limit, 100));
        // Classify from the immutable document, never from the current run.
        String query = """
                SELECT id, run_id, snapshot_id, schema_version, sha256, created_by, created_at,
                       report_json::jsonb->>'executionStatus' AS execution_status,
                       report_json::jsonb->>'sloVerdict' AS slo_verdict,
                       CASE WHEN report_json::jsonb->>'executionStatus' IN ('COMPLETED','FAILED','CANCELLED')
                                 AND report_json::jsonb->>'sloVerdict' <> 'EVALUATING'
                            THEN 'FINAL' ELSE 'INTERIM' END AS capture_state
                FROM report_snapshot
                """;
        if (runId != null) {
            return db.query(query + """
                     WHERE run_id = ?
                     ORDER BY CASE
                                WHEN report_json::jsonb->>'executionStatus' IN ('COMPLETED','FAILED','CANCELLED')
                                     AND report_json::jsonb->>'sloVerdict' IN ('PASS','FAIL','INSUFFICIENT_DATA') THEN 0
                                WHEN report_json::jsonb->>'executionStatus' IN ('COMPLETED','FAILED','CANCELLED')
                                     AND report_json::jsonb->>'sloVerdict' <> 'EVALUATING' THEN 1
                                ELSE 2
                              END, created_at DESC, id
                     LIMIT ?
                    """,
                    (row, i) -> mapSummary(row), runId, capped);
        }
        return db.query(query + " ORDER BY created_at DESC, id LIMIT ?", (row, i) -> mapSummary(row), capped);
    }

    @Transactional(readOnly = true)
    public CompatibilityReport compareCompatibility(UUID baselineRunId, UUID candidateRunId) {
        var runA = runs.get(baselineRunId);
        var runB = runs.get(candidateRunId);
        var snapA = snapshots.get(runA.snapshotId());
        var snapB = snapshots.get(runB.snapshotId());
        return RunCompatibility.check(baselineRunId, snapA.inputs(), candidateRunId, snapB.inputs());
    }

    /**
     * Evidence-safe retention: identifies old terminal runs older than cutoff while strictly
     * preserving active/recovering runs, targets with active/recovery-locked workload leases,
     * and any run referenced by a retained report_snapshot.
     */
    @Transactional
    public RetentionResult evaluateRetention(int olderThanDays, boolean dryRun, String actor) {
        int boundedDays = Math.max(1, Math.min(olderThanDays, 3650));
        Instant cutoff = Instant.now().minus(Duration.ofDays(boundedDays));
        OffsetDateTime cutoffTs = cutoff.atOffset(ZoneOffset.UTC);

        int protectedActive = Objects.requireNonNullElse(db.queryForObject("""
                SELECT count(*) FROM experiment_run r
                WHERE r.created_at < ?
                  AND (r.status IN ('QUEUED', 'SUBMITTING', 'RUNNING', 'STOPPING', 'RECOVERY_REQUIRED')
                       OR EXISTS (SELECT 1 FROM workload_lease wl WHERE wl.target_id = r.target_id AND wl.status IN ('ACTIVE', 'RECOVERY_LOCKED'))
                       OR EXISTS (SELECT 1 FROM workload_mutation_session wm WHERE wm.target_id = r.target_id AND wm.restoration_state NOT IN ('NOT_REQUIRED', 'RESTORED')))
                """, Integer.class, cutoffTs), 0);

        int protectedReports = Objects.requireNonNullElse(db.queryForObject("""
                SELECT count(*) FROM experiment_run r
                WHERE r.created_at < ?
                  AND EXISTS (SELECT 1 FROM report_snapshot rs WHERE rs.run_id = r.id)
                """, Integer.class, cutoffTs), 0);

        int eligible = Objects.requireNonNullElse(db.queryForObject("""
                SELECT count(*) FROM experiment_run r
                WHERE r.created_at < ?
                  AND r.status IN ('COMPLETED', 'FAILED', 'CANCELLED')
                  AND NOT EXISTS (SELECT 1 FROM report_snapshot rs WHERE rs.run_id = r.id)
                  AND NOT EXISTS (SELECT 1 FROM workload_lease wl WHERE wl.target_id = r.target_id AND wl.status IN ('ACTIVE', 'RECOVERY_LOCKED'))
                  AND NOT EXISTS (SELECT 1 FROM workload_mutation_session wm WHERE wm.target_id = r.target_id AND wm.restoration_state NOT IN ('NOT_REQUIRED', 'RESTORED'))
                """, Integer.class, cutoffTs), 0);

        int deleted = 0;
        if (!dryRun && eligible > 0) {
            // Preserve immutable foreign keys cleanly by only purging transient HTTP windows for eligible runs
            deleted = db.update("""
                    DELETE FROM experiment_worker_http_window w
                    USING experiment_attempt a, experiment_run r
                    WHERE w.attempt_id = a.id AND a.run_id = r.id
                      AND r.created_at < ?
                      AND r.status IN ('COMPLETED', 'FAILED', 'CANCELLED')
                      AND NOT EXISTS (SELECT 1 FROM report_snapshot rs WHERE rs.run_id = r.id)
                      AND NOT EXISTS (SELECT 1 FROM workload_lease wl WHERE wl.target_id = r.target_id AND wl.status IN ('ACTIVE', 'RECOVERY_LOCKED'))
                      AND NOT EXISTS (SELECT 1 FROM workload_mutation_session wm WHERE wm.target_id = r.target_id AND wm.restoration_state NOT IN ('NOT_REQUIRED', 'RESTORED'))
                    """, cutoffTs);
            db.update("INSERT INTO access_audit(actor, action, object_type, object_id, outcome) VALUES (?, 'RETENTION_PURGE', 'SYSTEM', ?, 'SUCCESS')",
                    actor, UUID.randomUUID());
        }
        return new RetentionResult(dryRun, cutoff, eligible, protectedActive, protectedReports, deleted);
    }

    public String export(UUID reportId, String format) {
        var saved = get(reportId);
        return switch (format == null ? "json" : format.toLowerCase(Locale.ROOT)) {
            case "html" -> ReportExporter.toHtml(saved.document());
            case "csv" -> ReportExporter.toCsv(saved.document());
            case "json" -> ReportExporter.toJson(canonical, saved.document());
            default -> throw new ExperimentDrafts.Problem(400, "Supported export formats are html, json, and csv.");
        };
    }

    private SavedReport verify(UUID id, UUID runId, UUID snapshotId, String schemaVersion,
                               String jsonText, String sha256, String createdBy, OffsetDateTime createdAt) {
        try {
            if (!K6PlanEnvelope.hash(jsonText).equals(sha256)) throw new IllegalArgumentException("Hash mismatch");
            var doc = canonical.readValue(jsonText, ReportDocument.class);
            if (!id.equals(doc.reportId()) || !runId.equals(doc.runId())) throw new IllegalArgumentException("Identity mismatch");
            return new SavedReport(id, runId, snapshotId, schemaVersion, doc, sha256, createdBy, createdAt);
        } catch (Exception corrupt) {
            throw new ExperimentDrafts.Problem(503, "Stored report snapshot integrity could not be verified.");
        }
    }

    private static ReportSummary mapSummary(ResultSet row) throws SQLException {
        return new ReportSummary(
                row.getObject("id", UUID.class),
                row.getObject("run_id", UUID.class),
                row.getObject("snapshot_id", UUID.class),
                row.getString("schema_version"),
                row.getString("sha256"),
                row.getString("created_by"),
                row.getObject("created_at", OffsetDateTime.class),
                row.getString("execution_status"), row.getString("slo_verdict"), row.getString("capture_state")
        );
    }

    private String encode(Object value) {
        try { return canonical.writeValueAsString(value); }
        catch (Exception e) { throw new IllegalStateException("Cannot serialize report snapshot.", e); }
    }
}
