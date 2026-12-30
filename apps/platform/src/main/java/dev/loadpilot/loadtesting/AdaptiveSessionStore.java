package dev.loadpilot.loadtesting;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.audit.AuditLog;
import dev.loadpilot.experiments.*;
import dev.loadpilot.loadtesting.AdaptiveModels.*;
import dev.loadpilot.measurements.SloVerdict;
import dev.loadpilot.targets.TargetStore;
import jakarta.validation.constraints.*;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Durable orchestration store for bounded adaptive capacity sessions.
 * Persists every trial observation and decision event; supports deterministic replay and idempotent cancellation.
 */
@Service
public class AdaptiveSessionStore {
    public record CreateRequest(@NotNull UUID snapshotId, Boolean startExecution, Method method) {
        public CreateRequest(UUID snapshotId) { this(snapshotId, null, null); }
    }

    public record RecordTrialRequest(
            UUID runId,
            @NotNull @Min(1) @Max(10000) Integer requestedRate,
            Double achievedRate,
            @NotNull SloVerdict.Outcome outcome,
            UUID evidenceId,
            @Min(0) long elapsedSeconds,
            boolean generatorSaturated,
            String note
    ) {}

    public record DecisionRecord(
            UUID id,
            int decisionIndex,
            String algorithmVersion,
            List<UUID> supportingEvidenceIds,
            Action action,
            Integer proposedRate,
            Conclusion conclusion,
            String reason,
            OffsetDateTime decidedAt
    ) {}

    public record SessionSummary(
            UUID id,
            UUID snapshotId,
            UUID targetId,
            String status,
            String algorithmVersion,
            Conclusion conclusion,
            Integer highestValidPassRate,
            Integer lowestValidFailRate,
            Integer nextProposedRate,
            String stopReason,
            int usedTrials,
            long elapsedSeconds,
            String createdBy,
            OffsetDateTime createdAt,
            OffsetDateTime updatedAt,
            @JsonInclude(JsonInclude.Include.NON_NULL) Integer activeTrialIndex,
            @JsonInclude(JsonInclude.Include.NON_NULL) UUID activeRunId,
            @JsonInclude(JsonInclude.Include.NON_NULL) UUID activeTrialSnapshotId,
            @JsonInclude(JsonInclude.Include.NON_NULL) String waitingReason,
            @JsonInclude(JsonInclude.Include.NON_NULL) String waitingDetail,
            @JsonInclude(JsonInclude.Include.NON_NULL) String waitingProfileSha256,
            Method method,
            @JsonInclude(JsonInclude.Include.NON_NULL) OffsetDateTime finishedAt
    ) {
        public SessionSummary(UUID id, UUID snapshotId, UUID targetId, String status, String algorithmVersion,
                              Conclusion conclusion, Integer highestValidPassRate, Integer lowestValidFailRate,
                              Integer nextProposedRate, String stopReason, int usedTrials, long elapsedSeconds,
                              String createdBy, OffsetDateTime createdAt, OffsetDateTime updatedAt) {
            this(id, snapshotId, targetId, status, algorithmVersion, conclusion, highestValidPassRate, lowestValidFailRate,
                    nextProposedRate, stopReason, usedTrials, elapsedSeconds, createdBy, createdAt, updatedAt,
                    null, null, null, null, null, null, Method.ADAPTIVE, null);
        }
    }

    public record SessionView(
            SessionSummary summary,
            Config config,
            List<TrialObservation> trials,
            List<DecisionRecord> decisions,
            boolean replayVerified,
            Map<Integer, UUID> trialRunIds
    ) {
        public SessionView(SessionSummary summary, Config config, List<TrialObservation> trials,
                           List<DecisionRecord> decisions, boolean replayVerified) {
            this(summary, config, trials, decisions, replayVerified, Map.of());
        }
    }

    private final JdbcTemplate db;
    private final ExperimentSnapshots.Store snapshots;
    private final ObjectMapper json;

    public AdaptiveSessionStore(JdbcTemplate db, ExperimentSnapshots.Store snapshots, ObjectMapper json) {
        this.db = db;
        this.snapshots = snapshots;
        this.json = json;
    }

    @Transactional
    public SessionView create(UUID snapshotId, String actor) { return create(snapshotId, Method.ADAPTIVE, actor); }

    @Transactional
    public SessionView create(UUID snapshotId, Method method, String actor) {
        var snapshot = snapshots.get(snapshotId);
        var inputs = snapshot.inputs();
        if (!"ADAPTIVE_LOAD".equals(inputs.mode())) {
            throw new ExperimentDrafts.Problem(400, "Adaptive capacity sessions require a finalized ADAPTIVE_LOAD snapshot.");
        }
        var settings = inputs.settings();
        var bounds = inputs.executionBounds();
        if (bounds == null || bounds.precisionIterationsPerSecond() == null) {
            throw new ExperimentDrafts.Problem(400, "Adaptive snapshot must specify an explicit precision step.");
        }
        if (TargetStore.productionLocked(db, inputs.target().namespace())) {
            throw new ExperimentDrafts.Problem(409, "This project has production lock enabled. Unlock it in Projects before starting an adaptive session.");
        }

        int maxRetries = Math.max(0, bounds.maximumAttemptsPerRun() - 1);
        var config = new Config(
                settings.minimumRate(),
                settings.maximumRate(),
                bounds.precisionIterationsPerSecond(),
                settings.repetitions(),
                settings.maximumRuns(),
                settings.totalBudgetSeconds(),
                bounds.maximumAttemptSeconds(settings),
                maxRetries
        );
        Decision initial = AdaptiveLoadEngine.decide(method.version(), config, List.of(), 0L, false);
        UUID id = UUID.randomUUID();
        String status = initial.action() == Action.PROPOSE_LOAD ? "ACTIVE" : "COMPLETED";
        db.update("""
                INSERT INTO adaptive_load_session
                    (id, snapshot_id, target_id, status, algorithm_version, config_json, conclusion,
                     highest_valid_pass_rate, lowest_valid_fail_rate, next_proposed_rate, stop_reason,
                     used_trials, elapsed_seconds, created_by, method)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
                """, id, snapshotId, inputs.target().id(), status, initial.algorithmVersion(),
                encode(config), initial.conclusion().name(),
                initial.highestValidPassRate(), initial.lowestValidFailRate(),
                initial.proposedRate(), initial.action() == Action.STOP ? initial.reason() : null,
                actor, method.name());
        insertDecision(id, 0, List.of(), initial);
        AuditLog.record(db, actor, "ADAPTIVE_SESSION_CREATED", "EXPERIMENT", id);
        return get(id);
    }

    @Transactional
    public SessionView recordTrial(UUID sessionId, RecordTrialRequest request, String actor) {
        var locked = db.query("SELECT * FROM adaptive_load_session WHERE id = ? FOR UPDATE",
                (row, i) -> new Object[]{mapSummary(row), decode(row.getString("config_json"), Config.class)}, sessionId);
        if (locked.isEmpty()) throw new ExperimentDrafts.Problem(404, "Adaptive session not found.");
        SessionSummary summary = (SessionSummary) locked.getFirst()[0];
        Config config = (Config) locked.getFirst()[1];
        if (!"ACTIVE".equals(summary.status())) {
            throw new ExperimentDrafts.Problem(409, "Adaptive session is no longer active; no further trials may be recorded.");
        }

        Integer expectedRate = summary.nextProposedRate();
        if (expectedRate == null || !expectedRate.equals(request.requestedRate())) {
            throw new ExperimentDrafts.Problem(409, "Trial load rate (" + request.requestedRate()
                    + ") does not match the current proposed bounded rate (" + expectedRate + ").");
        }

        List<TrialObservation> existingTrials = loadTrials(sessionId);
        int nextTrialIndex = existingTrials.size() + 1;
        long clampedElapsed = Math.max(0L, request.elapsedSeconds());
        long totalElapsed = summary.elapsedSeconds() + clampedElapsed;

        db.update("""
                INSERT INTO adaptive_load_trial
                    (id, session_id, trial_index, run_id, requested_rate, achieved_rate, outcome,
                     evidence_id, elapsed_seconds, generator_saturated, note, started_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT created_at FROM experiment_run WHERE id = ?))
                """, UUID.randomUUID(), sessionId, nextTrialIndex, request.runId(), request.requestedRate(),
                request.achievedRate(), request.outcome().name(), request.evidenceId(),
                clampedElapsed, request.generatorSaturated(), request.note(), request.runId());

        List<TrialObservation> allTrials = new ArrayList<>(existingTrials.size() + 1);
        allTrials.addAll(existingTrials);
        allTrials.add(new TrialObservation(nextTrialIndex, request.requestedRate(), request.achievedRate(),
                request.outcome(), request.evidenceId(), clampedElapsed, request.generatorSaturated(), request.note()));

        Decision decision = AdaptiveLoadEngine.decide(summary.algorithmVersion(), config, allTrials, totalElapsed, false);
        String nextStatus = decision.action() == Action.PROPOSE_LOAD ? "ACTIVE" : "COMPLETED";
        int nextDecisionIndex = Objects.requireNonNullElse(db.queryForObject(
                "SELECT count(*) FROM adaptive_load_decision WHERE session_id = ?", Integer.class, sessionId), 0);

        List<UUID> evidenceIds = allTrials.stream().map(TrialObservation::evidenceId).filter(Objects::nonNull).toList();
        insertDecision(sessionId, nextDecisionIndex, evidenceIds, decision);

        db.update("""
                UPDATE adaptive_load_session
                SET status = ?, conclusion = ?, highest_valid_pass_rate = ?, lowest_valid_fail_rate = ?,
                    next_proposed_rate = ?, stop_reason = ?, used_trials = ?, elapsed_seconds = ?,
                    active_trial_index = NULL, active_run_id = NULL, active_trial_snapshot_id = NULL,
                    waiting_reason = NULL, waiting_detail = NULL, waiting_profile_sha256 = NULL,
                    finished_at = CASE WHEN ? = 'ACTIVE' THEN NULL ELSE CURRENT_TIMESTAMP END,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """, nextStatus, decision.conclusion().name(), decision.highestValidPassRate(),
                decision.lowestValidFailRate(), decision.proposedRate(),
                decision.action() == Action.STOP ? decision.reason() : null,
                allTrials.size(), totalElapsed, nextStatus, sessionId);

        AuditLog.record(db, actor == null ? "adaptive-orchestrator" : actor, "ADAPTIVE_TRIAL_RECORDED", "EXPERIMENT", sessionId);
        return get(sessionId);
    }

    /** Idempotent trial completion for the durable orchestrator: ignores duplicate recording of the same runId. */
    @Transactional
    public SessionView completeActiveTrial(UUID sessionId, RecordTrialRequest request, String actor) {
        if (request.runId() != null && Boolean.TRUE.equals(db.queryForObject(
                "SELECT EXISTS (SELECT 1 FROM adaptive_load_trial WHERE session_id = ? AND run_id = ?)",
                Boolean.class, sessionId, request.runId()))) {
            return get(sessionId);
        }
        return recordTrial(sessionId, request, actor);
    }

    @Transactional(readOnly = true)
    public List<UUID> listActiveSessionIds() {
        return db.queryForList("SELECT id FROM adaptive_load_session WHERE status = 'ACTIVE' ORDER BY created_at ASC", UUID.class);
    }

    @Transactional(readOnly = true)
    public UUID findLatestSessionForSnapshot(UUID snapshotId) {
        return db.queryForList("SELECT id FROM adaptive_load_session WHERE snapshot_id = ? ORDER BY created_at DESC LIMIT 1",
                UUID.class, snapshotId).stream().findFirst().orElse(null);
    }

    @Transactional
    public void attachActiveTrial(UUID sessionId, int trialIndex, UUID trialSnapshotId, UUID runId) {
        db.update("""
                UPDATE adaptive_load_session
                SET active_trial_index = ?, active_trial_snapshot_id = ?, active_run_id = ?,
                    waiting_reason = NULL, waiting_detail = NULL, waiting_profile_sha256 = NULL,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ? AND status = 'ACTIVE'
                """, trialIndex, trialSnapshotId, runId, sessionId);
    }

    @Transactional
    public void markWaiting(UUID sessionId, UUID trialSnapshotId, String reason, String detail, String profileSha256) {
        db.update("""
                UPDATE adaptive_load_session
                SET active_trial_snapshot_id = COALESCE(?, active_trial_snapshot_id),
                    waiting_reason = ?, waiting_detail = ?, waiting_profile_sha256 = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ? AND status = 'ACTIVE'
                """, trialSnapshotId, reason, detail, profileSha256, sessionId);
    }

    @Transactional
    public SessionView exhaustBudget(UUID sessionId, long totalElapsedSeconds, String actor) {
        var locked = db.query("SELECT * FROM adaptive_load_session WHERE id = ? FOR UPDATE",
                (row, i) -> new Object[]{mapSummary(row), decode(row.getString("config_json"), Config.class)}, sessionId);
        if (locked.isEmpty()) throw new ExperimentDrafts.Problem(404, "Adaptive session not found.");
        SessionSummary summary = (SessionSummary) locked.getFirst()[0];
        Config config = (Config) locked.getFirst()[1];
        if (!"ACTIVE".equals(summary.status())) return get(sessionId);
        List<TrialObservation> trials = loadTrials(sessionId);
        long elapsed = Math.max(summary.elapsedSeconds(), totalElapsedSeconds);
        Decision decision = AdaptiveLoadEngine.decide(summary.algorithmVersion(), config, trials, elapsed, false);
        if (decision.action() != Action.STOP) return get(sessionId);
        int nextDecisionIndex = Objects.requireNonNullElse(db.queryForObject(
                "SELECT count(*) FROM adaptive_load_decision WHERE session_id = ?", Integer.class, sessionId), 0);
        List<UUID> evidenceIds = trials.stream().map(TrialObservation::evidenceId).filter(Objects::nonNull).toList();
        insertDecision(sessionId, nextDecisionIndex, evidenceIds, decision);
        db.update("""
                UPDATE adaptive_load_session
                SET status = 'COMPLETED', finished_at = CURRENT_TIMESTAMP, conclusion = ?, highest_valid_pass_rate = ?, lowest_valid_fail_rate = ?,
                    next_proposed_rate = NULL, stop_reason = ?, elapsed_seconds = ?,
                    active_trial_index = NULL, active_run_id = NULL, active_trial_snapshot_id = NULL,
                    waiting_reason = NULL, waiting_detail = NULL, waiting_profile_sha256 = NULL,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """, decision.conclusion().name(), decision.highestValidPassRate(), decision.lowestValidFailRate(),
                decision.reason(), elapsed, sessionId);
        AuditLog.record(db, actor == null ? "adaptive-orchestrator" : actor, "ADAPTIVE_BUDGET_EXHAUSTED", "EXPERIMENT", sessionId);
        return get(sessionId);
    }

    @Transactional
    public SessionView stop(UUID sessionId, String actor) {
        var locked = db.query("SELECT * FROM adaptive_load_session WHERE id = ? FOR UPDATE",
                (row, i) -> new Object[]{mapSummary(row), decode(row.getString("config_json"), Config.class)}, sessionId);
        if (locked.isEmpty()) throw new ExperimentDrafts.Problem(404, "Adaptive session not found.");
        SessionSummary summary = (SessionSummary) locked.getFirst()[0];
        Config config = (Config) locked.getFirst()[1];
        Map<Integer, UUID> runIds = new HashMap<>();
        List<TrialObservation> trials = loadTrials(sessionId, runIds);
        List<DecisionRecord> decisions = new ArrayList<>(loadDecisions(sessionId));
        if ("CANCELLED".equals(summary.status()) || "COMPLETED".equals(summary.status())) {
            return buildView(summary, config, trials, decisions, runIds); // Idempotent stop
        }
        Decision decision = AdaptiveLoadEngine.decide(summary.algorithmVersion(), config, trials, summary.elapsedSeconds(), true);
        List<UUID> evidenceIds = trials.stream().map(TrialObservation::evidenceId).filter(Objects::nonNull).toList();
        decisions.add(insertDecision(sessionId, decisions.size(), evidenceIds, decision));

        SessionSummary updated = db.queryForObject("""
                UPDATE adaptive_load_session
                SET status = 'CANCELLED', finished_at = CURRENT_TIMESTAMP, conclusion = ?, next_proposed_rate = NULL, stop_reason = ?,
                    active_trial_index = NULL, active_run_id = NULL, active_trial_snapshot_id = NULL,
                    waiting_reason = NULL, waiting_detail = NULL, waiting_profile_sha256 = NULL,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                RETURNING *
                """, (row, i) -> mapSummary(row), decision.conclusion().name(), decision.reason(), sessionId);
        AuditLog.record(db, actor, "ADAPTIVE_SESSION_STOPPED", "EXPERIMENT", sessionId);
        return buildView(updated, config, trials, List.copyOf(decisions), runIds);
    }

    @Transactional(readOnly = true)
    public SessionView get(UUID sessionId) {
        var rows = db.query("SELECT * FROM adaptive_load_session WHERE id = ?",
                (row, i) -> new Object[]{mapSummary(row), decode(row.getString("config_json"), Config.class)}, sessionId);
        if (rows.isEmpty()) throw new ExperimentDrafts.Problem(404, "Adaptive session not found.");
        SessionSummary summary = (SessionSummary) rows.getFirst()[0];
        Config config = (Config) rows.getFirst()[1];
        Map<Integer, UUID> runIds = new HashMap<>();
        List<TrialObservation> trials = loadTrials(sessionId, runIds);
        List<DecisionRecord> decisions = loadDecisions(sessionId);
        return buildView(summary, config, trials, decisions, runIds);
    }

    private SessionView buildView(SessionSummary summary, Config config, List<TrialObservation> trials,
                                  List<DecisionRecord> decisions, Map<Integer, UUID> runIds) {
        Decision replayed = AdaptiveLoadEngine.decide(summary.algorithmVersion(), config, trials, summary.elapsedSeconds(), "CANCELLED".equals(summary.status()));
        boolean replayMatches = replayed.conclusion() == summary.conclusion()
                && Objects.equals(replayed.proposedRate(), summary.nextProposedRate())
                && Objects.equals(replayed.highestValidPassRate(), summary.highestValidPassRate())
                && Objects.equals(replayed.lowestValidFailRate(), summary.lowestValidFailRate());
        return new SessionView(summary, config, trials, decisions, replayMatches, Map.copyOf(runIds));
    }

    @Transactional(readOnly = true)
    public List<SessionSummary> list(UUID targetId, int limit) {
        int capped = Math.max(1, Math.min(limit, 100));
        if (targetId != null) {
            return db.query("SELECT * FROM adaptive_load_session WHERE target_id = ? ORDER BY created_at DESC LIMIT ?",
                    (row, i) -> mapSummary(row), targetId, capped);
        }
        return db.query("SELECT * FROM adaptive_load_session ORDER BY created_at DESC LIMIT ?",
                (row, i) -> mapSummary(row), capped);
    }

    private List<TrialObservation> loadTrials(UUID sessionId) { return loadTrials(sessionId, new HashMap<>()); }

    /** Also records which run produced each trial in {@code runIds}. */
    private List<TrialObservation> loadTrials(UUID sessionId, Map<Integer, UUID> runIds) {
        return db.query("SELECT * FROM adaptive_load_trial WHERE session_id = ? ORDER BY trial_index", (row, i) -> {
            UUID runId = row.getObject("run_id", UUID.class);
            if (runId != null) runIds.put(row.getInt("trial_index"), runId);
            return new TrialObservation(
                    row.getInt("trial_index"),
                    row.getInt("requested_rate"),
                    row.getObject("achieved_rate") == null ? null : row.getDouble("achieved_rate"),
                    SloVerdict.Outcome.valueOf(row.getString("outcome")),
                    row.getObject("evidence_id", UUID.class),
                    row.getLong("elapsed_seconds"),
                    row.getBoolean("generator_saturated"),
                    row.getString("note"));
        }, sessionId);
    }

    private List<DecisionRecord> loadDecisions(UUID sessionId) {
        return db.query("SELECT * FROM adaptive_load_decision WHERE session_id = ? ORDER BY decision_index",
                (row, i) -> new DecisionRecord(
                        row.getObject("id", UUID.class),
                        row.getInt("decision_index"),
                        row.getString("algorithm_version"),
                        decodeUuidList(row.getString("supporting_evidence_ids")),
                        Action.valueOf(row.getString("action")),
                        row.getObject("proposed_rate") == null ? null : row.getInt("proposed_rate"),
                        Conclusion.valueOf(row.getString("conclusion")),
                        row.getString("reason"),
                        row.getObject("decided_at", OffsetDateTime.class)
                ), sessionId);
    }

    private DecisionRecord insertDecision(UUID sessionId, int index, List<UUID> evidenceIds, Decision decision) {
        UUID id = UUID.randomUUID();
        OffsetDateTime decidedAt = db.queryForObject("""
                INSERT INTO adaptive_load_decision
                    (id, session_id, decision_index, algorithm_version, supporting_evidence_ids,
                     action, proposed_rate, conclusion, reason)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                RETURNING decided_at
                """, OffsetDateTime.class, id, sessionId, index, decision.algorithmVersion(),
                encode(evidenceIds), decision.action().name(), decision.proposedRate(),
                decision.conclusion().name(), decision.reason());
        return new DecisionRecord(id, index, decision.algorithmVersion(), evidenceIds, decision.action(),
                decision.proposedRate(), decision.conclusion(), decision.reason(), decidedAt);
    }

    private SessionSummary mapSummary(ResultSet row) throws SQLException {
        return new SessionSummary(
                row.getObject("id", UUID.class),
                row.getObject("snapshot_id", UUID.class),
                row.getObject("target_id", UUID.class),
                row.getString("status"),
                row.getString("algorithm_version"),
                Conclusion.valueOf(row.getString("conclusion")),
                row.getObject("highest_valid_pass_rate") == null ? null : row.getInt("highest_valid_pass_rate"),
                row.getObject("lowest_valid_fail_rate") == null ? null : row.getInt("lowest_valid_fail_rate"),
                row.getObject("next_proposed_rate") == null ? null : row.getInt("next_proposed_rate"),
                row.getString("stop_reason"),
                row.getInt("used_trials"),
                row.getLong("elapsed_seconds"),
                row.getString("created_by"),
                row.getObject("created_at", OffsetDateTime.class),
                row.getObject("updated_at", OffsetDateTime.class),
                row.getObject("active_trial_index") == null ? null : row.getInt("active_trial_index"),
                row.getObject("active_run_id", UUID.class),
                row.getObject("active_trial_snapshot_id", UUID.class),
                row.getString("waiting_reason"),
                row.getString("waiting_detail"),
                row.getString("waiting_profile_sha256"),
                Method.valueOf(row.getString("method")),
                row.getObject("finished_at", OffsetDateTime.class)
        );
    }

    private String encode(Object value) {
        try { return json.writeValueAsString(value); }
        catch (Exception failed) { throw new IllegalStateException("Cannot encode adaptive payload.", failed); }
    }

    private <T> T decode(String value, Class<T> type) {
        try { return json.readValue(value, type); }
        catch (Exception failed) { throw new IllegalStateException("Cannot decode adaptive payload.", failed); }
    }

    private List<UUID> decodeUuidList(String value) {
        try {
            if (value == null || value.isBlank()) return List.of();
            UUID[] arr = json.readValue(value, UUID[].class);
            return List.of(arr);
        } catch (Exception failed) {
            return List.of();
        }
    }
}
