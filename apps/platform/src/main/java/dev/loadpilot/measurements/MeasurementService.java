package dev.loadpilot.measurements;

import com.fasterxml.jackson.databind.*;
import dev.loadpilot.experiments.*;
import dev.loadpilot.integrations.k6.K6PlanEnvelope;
import dev.loadpilot.targets.TargetStore;
import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.time.*;
import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Persists and verifies immutable deterministic SLO verdicts with SHA-256 integrity.
 * Never alters historical evidence or fabricates missing metrics.
 */
@Service
public class MeasurementService {
    public record SavedVerdict(
            UUID id,
            UUID runId,
            UUID attemptId,
            UUID snapshotId,
            String algorithmVersion,
            SloVerdict.Outcome outcome,
            MeasurementEvidence evidence,
            SloVerdict.Evaluation evaluation,
            String sha256,
            OffsetDateTime evaluatedAt
    ) {}

    public record VerdictView(
            UUID runId,
            String executionStatus,
            String outcome,
            String algorithmVersion,
            MeasurementEvidence evidence,
            SloVerdict.Evaluation evaluation,
            String sha256,
            OffsetDateTime evaluatedAt,
            String grafanaUrl
    ) {}

    private final JdbcTemplate db;
    private final RunIntents runs;
    private final ExperimentSnapshots.Store snapshots;
    private final RunResults results;
    private final TargetStore targets;
    private final ObjectMapper canonical;

    public MeasurementService(JdbcTemplate db, RunIntents runs, ExperimentSnapshots.Store snapshots,
                              RunResults results, TargetStore targets, ObjectMapper json) {
        this.db = db;
        this.runs = runs;
        this.snapshots = snapshots;
        this.results = results;
        this.targets = targets;
        this.canonical = json.copy()
                .setConfig(json.getSerializationConfig().with(MapperFeature.SORT_PROPERTIES_ALPHABETICALLY))
                .enable(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS);
    }

    @Transactional(readOnly = true)
    public VerdictView read(UUID runId) {
        var run = runs.get(runId);
        var saved = find(runId);
        String grafanaUrl = buildGrafanaUrl(run, saved);
        if (saved == null) {
            return new VerdictView(runId, run.status().name(), run.verdict(),
                    SloVerdict.ALGORITHM_VERSION, null, null, null, null, grafanaUrl);
        }
        return new VerdictView(runId, run.status().name(), saved.outcome().name(),
                saved.algorithmVersion(), saved.evidence(), saved.evaluation(),
                saved.sha256(), saved.evaluatedAt(), grafanaUrl);
    }

    @Transactional(readOnly = true)
    public SavedVerdict find(UUID runId) {
        var rows = db.query("SELECT * FROM experiment_measurement_verdict WHERE run_id = ?",
                (row, idx) -> verifyRow(
                        row.getObject("id", UUID.class),
                        row.getObject("run_id", UUID.class),
                        row.getObject("attempt_id", UUID.class),
                        row.getObject("snapshot_id", UUID.class),
                        row.getString("algorithm_version"),
                        row.getString("outcome"),
                        row.getString("evidence_json"),
                        row.getString("verdict_json"),
                        row.getString("sha256"),
                        row.getObject("evaluated_at", OffsetDateTime.class)),
                runId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    /**
     * Deterministically evaluates reconciled measurement evidence against the run's immutable
     * snapshot SLO policy and persists the immutable verdict.
     */
    @Transactional
    public SavedVerdict evaluateAndPersist(UUID runId, MeasurementEvidence evidence, ValidityPolicy validityPolicy, String actor) {
        if (db.queryForList("SELECT id FROM experiment_run WHERE id = ? FOR UPDATE", UUID.class, runId).isEmpty()) {
            throw new ExperimentDrafts.Problem(404, "Experiment run not found.");
        }
        var run = runs.get(runId);
        if (!run.status().terminal()) {
            throw new ExperimentDrafts.Problem(409, "A terminal run is required before recording a final SLO verdict.");
        }
        var snapshot = snapshots.get(run.snapshotId());
        var policy = snapshot.inputs().sloPolicy();
        if (policy == null) {
            throw new ExperimentDrafts.Problem(409, "Snapshot lacks an explicit SLO policy.");
        }
        if (evidence == null || !run.id().equals(evidence.runId()) || !run.attemptId().equals(evidence.attemptId())
                || !run.snapshotId().equals(evidence.snapshotId())) {
            throw new ExperimentDrafts.Problem(409, "Measurement evidence identity does not match the experiment run.");
        }
        if (evidence.generatorHealth() == null && evidence.generatorCpuUtilizationRatio() == null && evidence.generatorMemoryUtilizationRatio() == null) {
            evidence = evidence.withGeneratorHealth(GeneratorHealth.unknown("Generator usage was not measured for this result."));
        }
        // A verdict saved by an earlier rule version is final; it is never recalculated with newer rules.
        var earlier = find(runId);
        if (earlier != null && !SloVerdict.ALGORITHM_VERSION.equals(earlier.algorithmVersion())) return earlier;
        var evaluation = SloEvaluator.evaluate(policy, evidence, validityPolicy);
        String evidenceJson = encode(evidence);
        String verdictJson = encode(evaluation);
        String hash = computeHash(run.id(), run.attemptId(), run.snapshotId(), evaluation.algorithmVersion(),
                evaluation.outcome().name(), evidenceJson, verdictJson);

        if (earlier != null) {
            if (!earlier.sha256().equals(hash)) {
                throw new ExperimentDrafts.Problem(409, "This run already has a different immutable SLO verdict.");
            }
            return earlier;
        }

        UUID id = UUID.randomUUID();
        db.update("""
                INSERT INTO experiment_measurement_verdict
                    (id, run_id, attempt_id, snapshot_id, algorithm_version, outcome, evidence_json, verdict_json, sha256)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """, id, run.id(), run.attemptId(), run.snapshotId(), evaluation.algorithmVersion(),
                evaluation.outcome().name(), evidenceJson, verdictJson, hash);
        db.update("INSERT INTO access_audit(actor, action, object_type, object_id, outcome) VALUES (?, 'SLO_VERDICT_RECORDED', 'EXPERIMENT', ?, 'SUCCESS')",
                actor == null || actor.isBlank() ? "slo-evaluator" : actor, run.id());
        return find(runId);
    }

    /**
     * Evaluates a completed run from its saved whole-run summary when no separate post-warm-up
     * Prometheus reconciliation was supplied. Honestly sets warmupExcluded = (warmupSeconds == 0)
     * so runs with warm-up > 0 produce INSUFFICIENT_DATA instead of pretending warm-up was excluded.
     */
    @Transactional
    public SavedVerdict evaluateFromSavedRun(UUID runId, String actor) {
        var existing = find(runId);
        if (existing != null) return existing;
        var run = runs.get(runId);
        if ("EVALUATING".equals(run.verdict())) {
            throw new ExperimentDrafts.Problem(409, "Wait for automatic measurement collection before evaluating a saved summary.");
        }
        if (!run.status().terminal()) {
            throw new ExperimentDrafts.Problem(409, "Run must be terminal before evaluating saved results.");
        }
        var snapshot = snapshots.get(run.snapshotId());
        var inputs = snapshot.inputs();
        var saved = results.saved(runId);
        if (saved == null || saved.evidence() == null) {
            throw new ExperimentDrafts.Problem(409, "No saved final run summary is available for SLO evaluation.");
        }
        var ev = saved.evidence();
        var summary = ev.summary();
        boolean warmupExcluded = inputs.settings().warmupSeconds() == 0;
        Double durationSeconds = summary != null && summary.durationMs() != null && summary.durationMs() > 0
                ? summary.durationMs() / 1000.0
                : (ev.startedAt() != null && ev.finishedAt() != null
                    ? Duration.between(ev.startedAt(), ev.finishedAt()).toMillis() / 1000.0 : null);
        Long totalRequests = summary == null ? null : summary.httpRequests();
        Long failedRequests = (totalRequests != null && summary.k6HttpFailureRate() != null)
                ? Math.round(totalRequests * summary.k6HttpFailureRate()) : null;
        Double requestedRate = inputs.measurementRate() != null ? inputs.measurementRate().doubleValue() : null;
        Double achievedRate = (summary != null && summary.iterations() != null && durationSeconds != null && durationSeconds > 0)
                ? summary.iterations() / durationSeconds : null;
        double plannedDuration = inputs.settings().durationSeconds();
        Double coverage = (durationSeconds != null && plannedDuration > 0)
                ? Math.min(1.0, Math.max(0.0, durationSeconds / plannedDuration)) : null;
        long freshness = ev.finishedAt() != null && saved.recordedAt() != null
                ? Math.max(0L, Duration.between(ev.finishedAt(), saved.recordedAt().toInstant()).getSeconds()) : 0L;

        var evidence = new MeasurementEvidence(
                run.id(),
                run.attemptId(),
                run.shardId(),
                run.snapshotId(),
                ev.source(),
                warmupExcluded ? "MEASUREMENT_WINDOW_ZERO_WARMUP" : ev.scope(),
                ev.startedAt(),
                ev.finishedAt(),
                saved.recordedAt().toInstant(),
                warmupExcluded,
                durationSeconds,
                coverage,
                freshness,
                requestedRate,
                inputs.loadUnit(),
                achievedRate,
                totalRequests,
                failedRequests,
                summary == null ? null : summary.iterations(),
                summary == null ? null : summary.droppedIterations(),
                false,
                null,
                null,
                summary == null || summary.httpDurationMs() == null ? null : summary.httpDurationMs().p90(),
                summary == null || summary.httpDurationMs() == null ? null : summary.httpDurationMs().p95(),
                summary == null || summary.httpDurationMs() == null ? null : summary.httpDurationMs().p99(),
                null,
                null,
                null,
                false,
                false
        );
        return evaluateAndPersist(runId, evidence, ValidityPolicy.defaults(), actor);
    }

    private String buildGrafanaUrl(RunIntents.Run run, SavedVerdict saved) {
        try {
            // Non-locking read: read() runs in a readOnly transaction where SELECT ... FOR SHARE fails on PostgreSQL (25006).
            var target = targets.get(run.targetId());
            String ref = target.monitoringRef();
            if (ref == null || ref.isBlank()) return null;
            URI uri = URI.create(ref.trim());
            String scheme = uri.getScheme();
            if (!"https".equalsIgnoreCase(scheme) && !"http".equalsIgnoreCase(scheme)) return null;
            if (uri.getHost() == null || uri.getHost().isBlank()) return null;
            String sep = ref.contains("?") ? "&" : "?";
            StringBuilder url = new StringBuilder(ref.trim());
            url.append(sep).append("var-namespace=").append(URLEncoder.encode(target.namespace(), StandardCharsets.UTF_8));
            url.append("&var-deployment=").append(URLEncoder.encode(target.deployment(), StandardCharsets.UTF_8));
            url.append("&var-run=").append(URLEncoder.encode(run.id().toString(), StandardCharsets.UTF_8));
            if (saved != null && saved.evidence() != null
                    && saved.evidence().windowStartAt() != null && saved.evidence().windowEndAt() != null) {
                url.append("&from=").append(saved.evidence().windowStartAt().toEpochMilli());
                url.append("&to=").append(saved.evidence().windowEndAt().toEpochMilli());
            }
            return url.toString();
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    private SavedVerdict verifyRow(UUID id, UUID runId, UUID attemptId, UUID snapshotId, String algorithmVersion,
                                   String outcome, String evidenceJson, String verdictJson, String sha256, OffsetDateTime evaluatedAt) {
        try {
            String expected = computeHash(runId, attemptId, snapshotId, algorithmVersion, outcome, evidenceJson, verdictJson);
            if (!expected.equals(sha256)) throw new IllegalArgumentException("Hash mismatch");
            var evidence = canonical.readValue(evidenceJson, MeasurementEvidence.class);
            var evaluation = canonical.readValue(verdictJson, SloVerdict.Evaluation.class);
            var parsedOutcome = SloVerdict.Outcome.valueOf(outcome);
            if (evaluation.outcome() != parsedOutcome || !runId.equals(evidence.runId())) {
                throw new IllegalArgumentException("Payload mismatch");
            }
            return new SavedVerdict(id, runId, attemptId, snapshotId, algorithmVersion, parsedOutcome, evidence, evaluation, sha256, evaluatedAt);
        } catch (Exception corrupt) {
            throw new ExperimentDrafts.Problem(503, "Stored SLO verdict integrity could not be verified.");
        }
    }

    private static String computeHash(UUID runId, UUID attemptId, UUID snapshotId, String algorithmVersion,
                                      String outcome, String evidenceJson, String verdictJson) {
        return K6PlanEnvelope.hash(runId + "|" + attemptId + "|" + snapshotId + "|" + algorithmVersion + "|" + outcome + "|" + evidenceJson + "|" + verdictJson);
    }

    private String encode(Object value) {
        try {
            return canonical.writeValueAsString(value);
        } catch (Exception failed) {
            throw new IllegalStateException("Cannot serialize measurement payload.", failed);
        }
    }
}
