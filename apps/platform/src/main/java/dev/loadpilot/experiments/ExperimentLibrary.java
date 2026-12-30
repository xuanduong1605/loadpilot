package dev.loadpilot.experiments;

import java.security.Principal;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/experiments/library")
public class ExperimentLibrary {
    private static final String RUN_ENTRIES = """
            SELECT r.id, s.inputs_json::jsonb #>> '{target,name}' AS target_name,
                   s.inputs_json::jsonb #>> '{scenario,script,name}' AS script_name,
                   (s.inputs_json::jsonb #>> '{scenario,script,version}')::integer AS script_version,
                   r.revision, r.status, r.created_at AS listed_at,
                   COALESCE(r.display_name, s.display_name) AS display_name,
                   COALESCE(v.outcome, CASE
                       WHEN r.status = 'COMPLETED'
                            AND EXISTS (SELECT 1 FROM experiment_attempt a WHERE a.run_id = r.id AND a.attempt_number = 1 AND a.worker_uid IS NOT NULL)
                            AND m.run_id IS NOT NULL AND NOT m.finished AND m.attempts > 0
                       THEN 'EVALUATING'
                       ELSE 'UNEVALUATED'
                   END) AS verdict,
                   CASE WHEN v.verdict_json IS NOT NULL THEN NULLIF(v.verdict_json::jsonb ->> 'selectedLatencyMs', '')::double precision END AS latency_ms,
                   CASE WHEN v.verdict_json IS NOT NULL THEN v.verdict_json::jsonb ->> 'selectedLatencyPercentile' END AS latency_percentile,
                   CASE WHEN v.verdict_json IS NOT NULL THEN NULLIF(v.verdict_json::jsonb ->> 'totalThroughputRps', '')::double precision END AS throughput_rps,
                   (COALESCE(m.finished, FALSE)
                    AND EXISTS (SELECT 1 FROM experiment_resource_recovery c WHERE c.run_id = r.id AND c.absence_verified_at IS NOT NULL)
                    AND NOT %s) AS cleanup_verified
            FROM experiment_run r
            JOIN experiment_input_snapshot s ON s.id = r.snapshot_id
            LEFT JOIN experiment_measurement_verdict v ON v.run_id = r.id
            LEFT JOIN experiment_run_monitor m ON m.run_id = r.id
            WHERE r.created_by = ?
            """.formatted(WorkerRecoveryStore.UNVERIFIED_RESOURCES);
    private static final String NO_RUN_COLUMNS = """
                   NULL::text AS verdict, NULL::double precision AS latency_ms,
                   NULL::text AS latency_percentile, NULL::double precision AS throughput_rps,
                   NULL::boolean AS cleanup_verified
            """;
    private static final String DRAFT_ENTRIES = """
            SELECT d.id, t.name AS target_name, sc.name AS script_name, d.scenario_version AS script_version,
                   d.revision, 'DRAFT' AS status, d.updated_at AS listed_at, d.display_name,
                   %s
            FROM experiment_draft d
            JOIN registered_target t ON t.id = d.target_id
            LEFT JOIN scenario sc ON sc.id = d.scenario_id
            WHERE d.created_by = ?
            """.formatted(NO_RUN_COLUMNS);
    private static final String SNAPSHOT_ENTRIES = """
            SELECT s.id, s.inputs_json::jsonb #>> '{target,name}' AS target_name,
                   s.inputs_json::jsonb #>> '{scenario,script,name}' AS script_name,
                   (s.inputs_json::jsonb #>> '{scenario,script,version}')::integer AS script_version,
                   s.draft_revision AS revision, 'FINALIZED' AS status, s.created_at AS listed_at, s.display_name,
                   %s
            FROM experiment_input_snapshot s
            WHERE s.created_by = ? AND s.derived_from_snapshot_id IS NULL
            """.formatted(NO_RUN_COLUMNS);
    public enum Kind { DRAFTS, SNAPSHOTS, RUNS }

    public record Entry(UUID id, String targetName, String scriptName, Integer scriptVersion,
                        long revision, String status, OffsetDateTime listedAt, String displayName,
                        String verdict, Double latencyMs, String latencyPercentile,
                        Double throughputRps, Boolean cleanupVerified) {
        public Entry(UUID id, String targetName, String scriptName, Integer scriptVersion,
                     long revision, String status, OffsetDateTime listedAt, String displayName) {
            this(id, targetName, scriptName, scriptVersion, revision, status, listedAt, displayName,
                    null, null, null, null, null);
        }
        public Entry(UUID id, String targetName, String scriptName, Integer scriptVersion,
                     long revision, String status, OffsetDateTime listedAt) {
            this(id, targetName, scriptName, scriptVersion, revision, status, listedAt, null);
        }
    }
    public record Page(List<Entry> items, boolean hasMore, long total) {
        public Page(List<Entry> items, boolean hasMore) { this(items, hasMore, items.size()); }
    }
    public record ComparisonCandidate(Entry entry, UUID snapshotId) {}

    private final JdbcTemplate db;

    public ExperimentLibrary(JdbcTemplate db) { this.db = db; }

    @GetMapping
    public Page list(@RequestParam Kind kind, @RequestParam(defaultValue = "0") int offset,
                     @RequestParam(defaultValue = "20") int limit,
                     @RequestParam(required = false) String project, Principal operator) {
        if (offset < 0 || limit < 1 || limit > 100)
            throw new ExperimentDrafts.Problem(400, "Choose a nonnegative offset and a page size from 1 to 100.");
        String namespace = project == null || project.isBlank() ? null : project.trim();
        if (namespace != null && !namespace.matches("[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?"))
            throw new ExperimentDrafts.Problem(400, "Invalid project namespace filter.");
        var parameters = new ArrayList<Object>(List.of(operator.getName()));
        if (namespace != null) parameters.add(namespace);
        String scope = namespace == null ? "" : kind == Kind.DRAFTS ? " AND t.namespace = ?" : " AND s.inputs_json::jsonb #>> '{target,namespace}' = ?";
        String entries = switch (kind) {
            case DRAFTS -> DRAFT_ENTRIES;
            case SNAPSHOTS -> SNAPSHOT_ENTRIES;
            case RUNS -> RUN_ENTRIES;
        };
        String order = switch (kind) {
            case DRAFTS -> "d.updated_at DESC, d.id";
            case SNAPSHOTS -> "s.created_at DESC, s.id";
            case RUNS -> "r.created_at DESC, r.id";
        };
        String count = switch (kind) {
            case DRAFTS -> "experiment_draft d JOIN registered_target t ON t.id = d.target_id WHERE d.created_by = ?";
            case SNAPSHOTS -> "experiment_input_snapshot s WHERE s.created_by = ? AND s.derived_from_snapshot_id IS NULL";
            case RUNS -> "experiment_run r" + (namespace == null ? "" : " JOIN experiment_input_snapshot s ON s.id = r.snapshot_id") + " WHERE r.created_by = ?";
        };
        Long total = db.queryForObject("SELECT count(*) FROM " + count + scope, Long.class, parameters.toArray());
        parameters.add(limit + 1);
        parameters.add(offset);
        return page(entries + scope + " ORDER BY " + order + " DESC LIMIT ? OFFSET ?", limit, total == null ? 0L : total, parameters.toArray());
    }

    /** Filtered batch fetch of same-target completed runs that have a recorded worker result row. */
    public List<ComparisonCandidate> comparisonCandidates(String operator, UUID baseline, UUID target,
                                                          int offset, int limit) {
        return completedRuns("AND EXISTS (SELECT 1 FROM experiment_worker_result res WHERE res.run_id = r.id)", operator, baseline, target, limit, offset);
    }

    /** Recent completed runs on the same target (including runs without a usable whole-run result) for mismatch diagnostics. */
    public List<ComparisonCandidate> recentSameTargetCompletedRuns(String operator, UUID baseline, UUID target, int limit) {
        return completedRuns("", operator, baseline, target, limit, 0);
    }

    private List<ComparisonCandidate> completedRuns(String filter, String operator, UUID baseline, UUID target, int limit, int offset) {
        return db.query("""
                SELECT r.id, s.inputs_json::jsonb #>> '{target,name}' AS target_name,
                       s.inputs_json::jsonb #>> '{scenario,script,name}' AS script_name,
                       (s.inputs_json::jsonb #>> '{scenario,script,version}')::integer AS script_version,
                       r.revision, r.status, r.created_at AS listed_at,
                       COALESCE(r.display_name, s.display_name) AS display_name, r.snapshot_id
                FROM experiment_run r
                JOIN experiment_input_snapshot s ON s.id = r.snapshot_id
                WHERE r.created_by = ?
                  AND r.id <> ?
                  AND r.target_id = ?
                  AND r.status = 'COMPLETED' %s
                ORDER BY r.created_at DESC, r.id DESC
                LIMIT ? OFFSET ?
                """.formatted(filter), (row, index) -> new ComparisonCandidate(
                new Entry(row.getObject("id", UUID.class), row.getString("target_name"),
                        row.getString("script_name"), row.getObject("script_version", Integer.class),
                        row.getLong("revision"), row.getString("status"), row.getObject("listed_at", OffsetDateTime.class),
                        row.getString("display_name")),
                row.getObject("snapshot_id", UUID.class)),
                operator, baseline, target, limit, offset);
    }

    private Page page(String query, int limit, long total, Object... parameters) {
        var entries = db.query(query, (row, index) -> new Entry(row.getObject("id", UUID.class),
                row.getString("target_name"), row.getString("script_name"), row.getObject("script_version", Integer.class),
                row.getLong("revision"), row.getString("status"), row.getObject("listed_at", OffsetDateTime.class),
                row.getString("display_name"), row.getString("verdict"), row.getObject("latency_ms", Double.class),
                row.getString("latency_percentile"), row.getObject("throughput_rps", Double.class),
                row.getObject("cleanup_verified", Boolean.class)),
                parameters);
        return new Page(entries.subList(0, Math.min(limit, entries.size())), entries.size() > limit, total);
    }
}
