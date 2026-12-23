package dev.loadpilot.reporting;

import dev.loadpilot.experiments.ExperimentDrafts;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Saved capacity sessions and trials as flat rows for comparing search methods. Read-only, and nothing is filtered by
 * outcome: inconclusive, stopped and unfinished sessions are rows too. Contains no script source, URL or user name.
 */
@Service
public class EvaluationExport {
    public static final String FORMAT = "loadpilot-evaluation-v1";
    static final int MAXIMUM_SESSIONS = 1000;

    public enum Table { SESSIONS, TRIALS }

    public record Export(String format, Instant exportedAt, List<Map<String, Object>> sessions, List<Map<String, Object>> trials) {}

    private static final String SESSION_SQL = """
            SELECT s.id AS session_id, s.method, s.algorithm_version, s.status, s.conclusion,
                   i.inputs_json::jsonb #>> '{target,name}' AS service, i.inputs_json::jsonb #>> '{target,deployment}' AS deployment,
                   s.snapshot_id, i.sha256 AS snapshot_sha256, i.inputs_json::jsonb #>> '{scenario,script,sha256}' AS script_sha256,
                   (s.config_json::jsonb ->> 'minimumRate')::int AS minimum_rate, (s.config_json::jsonb ->> 'maximumRate')::int AS maximum_rate,
                   (s.config_json::jsonb ->> 'precisionStep')::int AS step, (s.config_json::jsonb ->> 'repetitions')::int AS matching_results,
                   s.highest_valid_pass_rate AS highest_pass, s.lowest_valid_fail_rate AS lowest_fail,
                   s.used_trials AS trials,
                   (SELECT count(*) FROM adaptive_load_trial t WHERE t.session_id = s.id AND t.outcome = 'INSUFFICIENT_DATA')::int AS insufficient_trials,
                   (SELECT count(*) FROM (SELECT 1 FROM adaptive_load_trial t WHERE t.session_id = s.id GROUP BY t.requested_rate
                        HAVING bool_or(t.outcome = 'PASS') AND bool_or(t.outcome = 'FAIL')) mixed)::int AS mixed_levels,
                   s.created_at AS started_at, s.finished_at,
                   round(extract(epoch FROM s.finished_at - s.created_at)::numeric, 1) AS clock_seconds,
                   s.stop_reason
            FROM adaptive_load_session s JOIN experiment_input_snapshot i ON i.id = s.snapshot_id
            WHERE s.id = ANY (?) ORDER BY s.created_at, s.id
            """;

    private static final String TRIAL_SQL = """
            SELECT t.session_id, s.method, t.trial_index, t.run_id, t.requested_rate, t.achieved_rate, t.outcome,
                   v.algorithm_version AS verdict_version,
                   (v.evidence_json::jsonb ->> 'p95LatencyMs')::double precision AS p95_ms,
                   (v.verdict_json::jsonb ->> 'errorRatio')::double precision AS error_ratio,
                   (v.evidence_json::jsonb ->> 'totalRequests')::bigint AS requests,
                   (v.evidence_json::jsonb ->> 'droppedIterations')::bigint AS dropped_iterations,
                   COALESCE(v.evidence_json::jsonb #>> '{generatorHealth,state}', 'NOT_MEASURED') AS generator_state,
                   (v.evidence_json::jsonb ->> 'generatorCpuUtilizationRatio')::double precision AS generator_cpu_ratio,
                   (v.evidence_json::jsonb ->> 'generatorMemoryUtilizationRatio')::double precision AS generator_memory_ratio,
                   t.started_at, t.recorded_at,
                   round(extract(epoch FROM t.recorded_at - t.started_at)::numeric, 1) AS clock_seconds,
                   t.elapsed_seconds AS measured_seconds, t.note
            FROM adaptive_load_trial t
            JOIN adaptive_load_session s ON s.id = t.session_id
            LEFT JOIN experiment_measurement_verdict v ON v.run_id = t.run_id
            WHERE t.session_id = ANY (?) ORDER BY s.created_at, s.id, t.trial_index
            """;

    private final JdbcTemplate db;

    public EvaluationExport(JdbcTemplate db) { this.db = db; }

    @Transactional(readOnly = true)
    public Export read(UUID targetId) {
        var ids = targetId == null
                ? db.queryForList("SELECT id FROM adaptive_load_session ORDER BY created_at LIMIT ?", UUID.class, MAXIMUM_SESSIONS + 1)
                : db.queryForList("SELECT id FROM adaptive_load_session WHERE target_id = ? ORDER BY created_at LIMIT ?", UUID.class, targetId, MAXIMUM_SESSIONS + 1);
        // Refuse rather than silently leave sessions out of an evaluation.
        if (ids.size() > MAXIMUM_SESSIONS)
            throw new ExperimentDrafts.Problem(409, "More than " + MAXIMUM_SESSIONS + " sessions match. Export one service at a time.");
        UUID[] keys = ids.toArray(UUID[]::new);
        return new Export(FORMAT, Instant.now(), rows(SESSION_SQL, keys), rows(TRIAL_SQL, keys));
    }

    @Transactional(readOnly = true)
    public String csv(UUID targetId, Table table) {
        var export = read(targetId);
        var rows = table == Table.SESSIONS ? export.sessions() : export.trials();
        var csv = new StringBuilder(String.join(",", columns(table))).append('\n');
        for (var row : rows) {
            var cells = new StringJoiner(",");
            row.values().forEach(value -> cells.add(value == null ? "" : ReportExporter.sanitizeCsvCell(value.toString())));
            csv.append(cells).append('\n');
        }
        return csv.toString();
    }

    private List<String> columns(Table table) {
        return db.query(table == Table.SESSIONS ? SESSION_SQL : TRIAL_SQL, statement -> statement.setArray(1, statement.getConnection().createArrayOf("uuid", new UUID[0])), result -> {
            var names = new ArrayList<String>();
            for (int i = 1; i <= result.getMetaData().getColumnCount(); i++) names.add(result.getMetaData().getColumnLabel(i));
            return names;
        });
    }

    private List<Map<String, Object>> rows(String sql, UUID[] keys) {
        return db.query(sql, statement -> statement.setArray(1, statement.getConnection().createArrayOf("uuid", keys)), (row, index) -> {
            var out = new LinkedHashMap<String, Object>();
            for (int i = 1; i <= row.getMetaData().getColumnCount(); i++) {
                Object value = row.getObject(i);
                if (value instanceof java.sql.Timestamp at) value = at.toInstant();
                if (value instanceof BigDecimal number) value = number.doubleValue();
                out.put(row.getMetaData().getColumnLabel(i), value);
            }
            return out;
        });
    }
}
