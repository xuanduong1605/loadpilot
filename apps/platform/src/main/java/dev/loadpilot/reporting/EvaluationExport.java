package dev.loadpilot.reporting;

import dev.loadpilot.experiments.ExperimentDrafts;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Saved capacity sessions and optimizations with their tests, as flat rows for comparing methods. Read-only, and nothing is filtered by
 * outcome: inconclusive, stopped and unfinished sessions are rows too. Contains no script source, URL or user name.
 */
@Service
public class EvaluationExport {
    public static final String FORMAT = "loadpilot-evaluation-v1";
    static final int MAXIMUM_SESSIONS = 1000;

    public enum Table {
        SESSIONS(SESSION_SQL), TRIALS(TRIAL_SQL), OPTIMIZATIONS(OPTIMIZATION_SQL), SETUPS(SETUP_SQL), SETUP_TESTS(SETUP_TEST_SQL);
        private final String sql;
        Table(String sql) { this.sql = sql; }
        String source() { return ordinal() < 2 ? "adaptive_load_session" : "optimization_session"; }
    }

    public record Export(String format, Instant exportedAt, List<Map<String, Object>> sessions, List<Map<String, Object>> trials,
                         List<Map<String, Object>> optimizations, List<Map<String, Object>> setups, List<Map<String, Object>> setupTests) {}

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

    private static final String OPTIMIZATION_SQL = """
            SELECT s.id AS session_id, s.method, s.algorithm_version, s.status, s.conclusion,
                   i.inputs_json::jsonb #>> '{target,name}' AS service, i.inputs_json::jsonb #>> '{target,deployment}' AS deployment,
                   s.snapshot_id, i.sha256 AS snapshot_sha256, i.inputs_json::jsonb #>> '{scenario,script,sha256}' AS script_sha256,
                   (s.policy_json::jsonb ->> 'requiredLoadRate')::int AS required_rate,
                   (s.policy_json::jsonb ->> 'minReplicas')::int AS minimum_replicas, (s.policy_json::jsonb ->> 'maxReplicas')::int AS maximum_replicas,
                   (s.policy_json::jsonb ->> 'minCpuMillicores')::int AS minimum_cpu_m, (s.policy_json::jsonb ->> 'maxCpuMillicores')::int AS maximum_cpu_m,
                   (s.policy_json::jsonb ->> 'cpuStepMillicores')::int AS cpu_step_m, s.matching_results,
                   w.original_replicas, w.original_cpu_request_m, w.original_cpu_limit_m,
                   s.recommended_replicas AS best_replicas, s.recommended_cpu_m AS best_cpu_m, s.best_allocated_cpu_m AS best_total_cpu_m,
                   (SELECT count(*) FROM optimization_candidate c WHERE c.session_id = s.id)::int AS setups,
                   (SELECT count(*) FROM optimization_trial t WHERE t.session_id = s.id)::int AS tests,
                   (SELECT count(*) FROM optimization_trial t WHERE t.session_id = s.id AND t.outcome = 'INSUFFICIENT_DATA')::int AS insufficient_tests,
                   s.created_at AS started_at, s.finished_at,
                   round(extract(epoch FROM s.finished_at - s.created_at)::numeric, 1) AS clock_seconds,
                   COALESCE(w.restoration_state, s.restoration_state) AS restoration_state, s.stop_reason
            FROM optimization_session s JOIN experiment_input_snapshot i ON i.id = s.snapshot_id
            LEFT JOIN workload_mutation_session w ON w.id = s.workload_session_id
            WHERE s.id = ANY (?) ORDER BY s.created_at, s.id
            """;

    private static final String SETUP_SQL = """
            SELECT c.session_id, s.method, c.candidate_index AS setup_index, c.replicas, c.cpu_millicores AS cpu_m, c.total_allocated_cpu_m AS total_cpu_m,
                   c.tested_load_rate AS requested_rate, c.rollout_succeeded, c.verdict, c.feasible,
                   (SELECT count(*) FROM optimization_trial t WHERE t.session_id = c.session_id AND t.candidate_index = c.candidate_index)::int AS tests,
                   c.measured_p95_ms AS slowest_matching_latency_ms, c.measured_error_ratio AS error_ratio, c.evidence_id AS run_id,
                   c.evaluated_at AS recorded_at, c.note
            FROM optimization_candidate c JOIN optimization_session s ON s.id = c.session_id
            WHERE c.session_id = ANY (?) ORDER BY s.created_at, s.id, c.candidate_index
            """;

    private static final String SETUP_TEST_SQL = """
            SELECT t.session_id, s.method, t.candidate_index AS setup_index, t.trial_index AS test_index, t.run_id, t.outcome,
                   v.algorithm_version AS verdict_version, t.latency_ms, t.error_ratio, t.achieved_rate,
                   COALESCE(v.evidence_json::jsonb #>> '{generatorHealth,state}', 'NOT_MEASURED') AS generator_state,
                   t.started_at, t.recorded_at, round(extract(epoch FROM t.recorded_at - t.started_at)::numeric, 1) AS clock_seconds, t.note
            FROM optimization_trial t JOIN optimization_session s ON s.id = t.session_id
            LEFT JOIN experiment_measurement_verdict v ON v.run_id = t.run_id
            WHERE t.session_id = ANY (?) ORDER BY s.created_at, s.id, t.candidate_index, t.trial_index
            """;

    private final JdbcTemplate db;

    public EvaluationExport(JdbcTemplate db) { this.db = db; }

    @Transactional(readOnly = true)
    public Export read(UUID targetId) {
        UUID[] adaptiveIds = sessionIds("adaptive_load_session", targetId);
        UUID[] optIds = sessionIds("optimization_session", targetId);
        return new Export(FORMAT, Instant.now(),
                adaptiveIds.length == 0 ? List.of() : rows(Table.SESSIONS.sql, adaptiveIds),
                adaptiveIds.length == 0 ? List.of() : rows(Table.TRIALS.sql, adaptiveIds),
                optIds.length == 0 ? List.of() : rows(Table.OPTIMIZATIONS.sql, optIds),
                optIds.length == 0 ? List.of() : rows(Table.SETUPS.sql, optIds),
                optIds.length == 0 ? List.of() : rows(Table.SETUP_TESTS.sql, optIds));
    }

    private UUID[] sessionIds(String source, UUID targetId) {
        var ids = targetId == null
                ? db.queryForList("SELECT id FROM " + source + " ORDER BY created_at LIMIT ?", UUID.class, MAXIMUM_SESSIONS + 1)
                : db.queryForList("SELECT id FROM " + source + " WHERE target_id = ? ORDER BY created_at LIMIT ?", UUID.class, targetId, MAXIMUM_SESSIONS + 1);
        // Refuse rather than silently leave sessions out of an evaluation.
        if (ids.size() > MAXIMUM_SESSIONS)
            throw new ExperimentDrafts.Problem(409, "More than " + MAXIMUM_SESSIONS + " sessions match. Export one service at a time.");
        return ids.toArray(UUID[]::new);
    }

    @Transactional(readOnly = true)
    public String csv(UUID targetId, Table table) {
        UUID[] ids = sessionIds(table.source(), targetId);
        var rows = ids.length == 0 ? List.<Map<String, Object>>of() : rows(table.sql, ids);
        var headers = rows.isEmpty() ? columns(table) : rows.getFirst().keySet();
        var csv = new StringBuilder(String.join(",", headers)).append('\n');
        for (var row : rows) {
            var cells = new StringJoiner(",");
            row.values().forEach(value -> cells.add(value == null ? "" : ReportExporter.sanitizeCsvCell(value.toString())));
            csv.append(cells).append('\n');
        }
        return csv.toString();
    }

    private List<String> columns(Table table) {
        return db.query(table.sql, statement -> statement.setArray(1, statement.getConnection().createArrayOf("uuid", new UUID[0])), result -> {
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
