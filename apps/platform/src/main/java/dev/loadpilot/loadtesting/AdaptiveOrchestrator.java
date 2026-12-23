package dev.loadpilot.loadtesting;

import com.fasterxml.jackson.annotation.JsonInclude;
import dev.loadpilot.experiments.*;
import dev.loadpilot.integrations.WorkerConnections;
import dev.loadpilot.integrations.WorkerCredentialVerifier;
import dev.loadpilot.integrations.k6.ExecutionSourcePolicy;
import dev.loadpilot.integrations.k6.RuntimeAdmission;
import dev.loadpilot.loadtesting.AdaptiveModels.*;
import dev.loadpilot.measurements.MeasurementService;
import dev.loadpilot.measurements.SloVerdict;
import dev.loadpilot.scenarios.ScriptParser;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

/**
 * Durable orchestrator for bounded adaptive steady-load capacity sessions (LP-01).
 * Derives bounded single-run trials from immutable ADAPTIVE_LOAD snapshots, submits them through the
 * normal protected RunStarts pipeline (preserving runtime admission and safety guards), records real
 * persisted run/measurement verdicts into AdaptiveSessionStore, and supports idempotent retry/restart/stop.
 */
@Service
public class AdaptiveOrchestrator {
    private static final Logger log = LoggerFactory.getLogger(AdaptiveOrchestrator.class);

    public record Readiness(
            RunStarts.Gate gate,
            String message,
            UUID existingSessionId,
            Integer initialProposedRate,
            int minimumRate,
            int maximumRate,
            int precision,
            int maximumRuns,
            long totalBudgetSeconds,
            WorkerCredentialVerifier.State workerState,
            Instant workerTokenExpiresAt,
            boolean workerTokenExpiringSoon,
            @JsonInclude(JsonInclude.Include.NON_NULL) String failureKind,
            @JsonInclude(JsonInclude.Include.NON_NULL) List<ScriptParser.Finding> scriptFindings
    ) {}

    private final AdaptiveSessionStore sessions;
    private final ExperimentSnapshots.Store snapshots;
    private final RunIntents runs;
    private final RunStarts runStarts;
    private final MeasurementService measurements;
    private final WorkerConnections workers;
    private final ExecutionSourcePolicy sourcePolicy;
    private final RuntimeAdmission admission;
    private final boolean monitoring;
    @Autowired(required = false)
    private RuntimeVerificationService runtimeVerification;

    @Autowired
    public AdaptiveOrchestrator(
            AdaptiveSessionStore sessions,
            ExperimentSnapshots.Store snapshots,
            RunIntents runs,
            RunStarts runStarts,
            MeasurementService measurements,
            WorkerConnections workers,
            ExecutionSourcePolicy sourcePolicy,
            RuntimeAdmission admission,
            @Value("${platform.execution.monitor-enabled:false}") boolean monitoring) {
        this.sessions = sessions;
        this.snapshots = snapshots;
        this.runs = runs;
        this.runStarts = runStarts;
        this.measurements = measurements;
        this.workers = workers;
        this.sourcePolicy = sourcePolicy;
        this.admission = admission;
        this.monitoring = monitoring;
    }

    public static UUID trialRequestKey(UUID sessionId, int trialIndex) {
        return UUID.nameUUIDFromBytes(("loadpilot:adaptive:" + sessionId + ":trial:" + trialIndex).getBytes(StandardCharsets.UTF_8));
    }

    public Readiness readiness(UUID snapshotId) {
        var snapshot = snapshots.get(snapshotId);
        var inputs = snapshot.inputs();
        if (!"experiment-input-v5".equals(inputs.schemaVersion()) || !"ADAPTIVE_LOAD".equals(inputs.mode())) {
            throw new ExperimentDrafts.Problem(400, "MODE_MISMATCH: Adaptive readiness requires a finalized ADAPTIVE_LOAD snapshot.");
        }
        var settings = inputs.settings();
        var bounds = inputs.executionBounds();
        if (bounds == null || bounds.precisionIterationsPerSecond() == null) {
            throw new ExperimentDrafts.Problem(400, "Adaptive snapshot must specify an explicit precision step.");
        }
        runs.verifySnapshotScope(snapshotId);
        int maxRetries = Math.max(0, bounds.maximumAttemptsPerRun() - 1);
        var config = new Config(
                settings.minimumRate(), settings.maximumRate(), bounds.precisionIterationsPerSecond(),
                settings.repetitions(), settings.maximumRuns(), settings.totalBudgetSeconds(),
                bounds.maximumAttemptSeconds(settings), maxRetries);
        Decision initial = AdaptiveLoadEngine.decide(config, List.of(), 0L, false);
        UUID existingSessionId = sessions.findLatestSessionForSnapshot(snapshotId);

        if (!monitoring) {
            return new Readiness(RunStarts.Gate.MONITOR_DISABLED, RunStarts.Gate.MONITOR_DISABLED.message(),
                    existingSessionId, initial.proposedRate(), settings.minimumRate(), settings.maximumRate(),
                    bounds.precisionIterationsPerSecond(), settings.maximumRuns(), settings.totalBudgetSeconds(),
                    null, null, false, null, null);
        }
        if (!admission.available()) {
            String msg = admission.unavailabilityReason() != null
                    ? admission.unavailabilityReason() : RunStarts.Gate.RUNTIME_ADMISSION_UNCONFIGURED.message();
            String kind = admission.unavailabilityReason() != null ? "TRUST_CONFIG_INVALID" : "UNCONFIGURED";
            return new Readiness(RunStarts.Gate.RUNTIME_ADMISSION_UNCONFIGURED, msg,
                    existingSessionId, initial.proposedRate(), settings.minimumRate(), settings.maximumRate(),
                    bounds.precisionIterationsPerSecond(), settings.maximumRuns(), settings.totalBudgetSeconds(),
                    null, null, false, kind, null);
        }
        var worker = workers.check(inputs.target().id());
        if (worker.state() != WorkerCredentialVerifier.State.READY) {
            return new Readiness(RunStarts.Gate.WORKER_CONNECTION_NOT_READY, worker.message(),
                    existingSessionId, initial.proposedRate(), settings.minimumRate(), settings.maximumRate(),
                    bounds.precisionIterationsPerSecond(), settings.maximumRuns(), settings.totalBudgetSeconds(),
                    worker.state(), worker.tokenExpiresAt(), worker.expiringSoon(), null, null);
        }
        try {
            sourcePolicy.verify(inputs);
        } catch (ExecutionSourcePolicy.Violation violation) {
            return new Readiness(RunStarts.Gate.INVALID_SCRIPT_POLICY, violation.getMessage(),
                    existingSessionId, initial.proposedRate(), settings.minimumRate(), settings.maximumRate(),
                    bounds.precisionIterationsPerSecond(), settings.maximumRuns(), settings.totalBudgetSeconds(),
                    worker.state(), worker.tokenExpiresAt(), worker.expiringSoon(),
                    violation.primaryCode(), violation.findings());
        }
        String msg = worker.expiringSoon() ? worker.message()
                : "Adaptive session is ready. Trial 1 will start at " + initial.proposedRate() + " iter/s; each trial checks signed runtime admission.";
        return new Readiness(RunStarts.Gate.READY, msg,
                existingSessionId, initial.proposedRate(), settings.minimumRate(), settings.maximumRate(),
                bounds.precisionIterationsPerSecond(), settings.maximumRuns(), settings.totalBudgetSeconds(),
                worker.state(), worker.tokenExpiresAt(), worker.expiringSoon(), null, null);
    }

    /** Creates an adaptive session and attempts to schedule its first bounded single-run trial immediately. */
    public AdaptiveSessionStore.SessionView start(UUID snapshotId, String actor) { return start(snapshotId, Method.ADAPTIVE, actor); }

    public AdaptiveSessionStore.SessionView start(UUID snapshotId, Method method, String actor) {
        var check = readiness(snapshotId);
        if (check.gate() != RunStarts.Gate.READY) {
            throw new ExperimentDrafts.Problem(check.gate() == RunStarts.Gate.INVALID_SCRIPT_POLICY ? 422 : 503, check.message());
        }
        var created = sessions.create(snapshotId, method, actor);
        advanceSession(created.summary().id());
        return sessions.get(created.summary().id());
    }

    /** Idempotently stops scheduling further trials and requests stop on any in-flight trial run. */
    public AdaptiveSessionStore.SessionView stop(UUID sessionId, String actor) {
        var before = sessions.get(sessionId);
        UUID inFlightRunId = before.summary().activeRunId();
        var stopped = sessions.stop(sessionId, actor);
        if (inFlightRunId != null) {
            try {
                runs.stop(inFlightRunId, actor);
            } catch (RuntimeException ignored) {
                // Run may already be terminal; session stop remains durable.
            }
        }
        return stopped;
    }

    public void scheduledTick() {
        if (!monitoring) return;
        advanceAll();
    }

    public void advanceAll() {
        for (UUID sessionId : sessions.listActiveSessionIds()) {
            try {
                advanceSession(sessionId);
            } catch (RuntimeException failed) {
                log.warn("adaptive_orchestrator_tick_failed session_id={} exception={}",
                        sessionId, failed.getClass().getSimpleName());
            }
        }
    }

    /** Advances one active adaptive session by at most one state step (collect completed trial or launch next trial). */
    public AdaptiveSessionStore.SessionView advanceSession(UUID sessionId) {
        var view = sessions.get(sessionId);
        var summary = view.summary();
        if (!"ACTIVE".equals(summary.status())) return view;

        // 1. If a trial run is already in flight, check whether it has finished and been evaluated.
        if (summary.activeRunId() != null) {
            var run = runs.get(summary.activeRunId());
            if (!run.status().terminal()) {
                return view;
            }
            var saved = measurements.find(run.id());
            if (run.status() == RunLifecycle.Status.COMPLETED && saved == null && "EVALUATING".equals(run.verdict())) {
                // Wait for WorkerResultService to persist the post-warm-up SLO verdict before advancing.
                return view;
            }
            SloVerdict.Outcome outcome = saved != null ? saved.outcome() : SloVerdict.Outcome.INSUFFICIENT_DATA;
            Double achieved = saved != null && saved.evidence() != null ? saved.evidence().achievedLoadRate() : null;
            boolean saturated = saved != null && saved.evaluation() != null && saved.evaluation().validity() != null
                    && saved.evaluation().validity().generatorSaturated();
            UUID evidenceId = saved != null ? saved.id() : null;
            long elapsed = saved != null && saved.evidence() != null && saved.evidence().windowDurationSeconds() != null
                    ? Math.max(1L, Math.round(saved.evidence().windowDurationSeconds()))
                    : Math.max(1L, Duration.between(summary.updatedAt().toInstant(), Instant.now()).toSeconds());
            String note = saved != null && saved.evaluation() != null
                    ? saved.evaluation().summary()
                    : "Trial run ended with status " + run.status().name() + " without a valid SLO verdict.";
            Integer requestedRate = summary.nextProposedRate();
            if (requestedRate == null) return view;
            var recorded = sessions.completeActiveTrial(sessionId, new AdaptiveSessionStore.RecordTrialRequest(
                    run.id(), requestedRate, achieved, outcome, evidenceId, elapsed, saturated, note), "adaptive-orchestrator");
            if (!"ACTIVE".equals(recorded.summary().status())) {
                return recorded;
            }
            view = recorded;
            summary = view.summary();
        }

        // 2. Enforce aggregate wall-clock budget (including waiting time for missing receipts).
        long wallElapsed = Math.max(summary.elapsedSeconds(),
                Duration.between(summary.createdAt().toInstant(), Instant.now()).toSeconds());
        if (wallElapsed >= view.config().totalBudgetSeconds()) {
            return sessions.exhaustBudget(sessionId, wallElapsed, "adaptive-orchestrator");
        }

        // 3. No active trial: derive bounded single-run snapshot for nextProposedRate and start idempotently.
        Integer nextRate = summary.nextProposedRate();
        if (nextRate == null) return view;
        int nextTrialIndex = summary.usedTrials() + 1;
        UUID reqKey = trialRequestKey(sessionId, nextTrialIndex);

        // Idempotent recovery: if a run for this exact trial requestKey already exists (e.g. crash right after reserve), re-attach it.
        UUID existingRun = runs.findRequest(reqKey);
        if (existingRun != null) {
            var run = runs.get(existingRun);
            sessions.attachActiveTrial(sessionId, nextTrialIndex, run.snapshotId(), existingRun);
            return sessions.get(sessionId);
        }

        UUID trialSnapshotId = summary.activeTrialSnapshotId();
        ExperimentSnapshots.Snapshot trialSnapshot;
        if (trialSnapshotId != null) {
            var candidate = snapshots.get(trialSnapshotId);
            if (nextRate.equals(candidate.inputs().measurementRate())) {
                trialSnapshot = candidate;
            } else {
                trialSnapshot = snapshots.deriveSingleRunTrial(summary.snapshotId(), nextRate,
                        "Trial " + nextTrialIndex + " (" + nextRate + " iter/s)", summary.createdBy());
            }
        } else {
            trialSnapshot = snapshots.deriveSingleRunTrial(summary.snapshotId(), nextRate,
                    "Trial " + nextTrialIndex + " (" + nextRate + " iter/s)", summary.createdBy());
        }

        try {
            var started = runStarts.request(
                    new RunIntents.Start(trialSnapshot.id(), reqKey, trialSnapshot.sha256(), true),
                    summary.createdBy());
            sessions.attachActiveTrial(sessionId, nextTrialIndex, trialSnapshot.id(), started.id());
        } catch (RunStarts.Unavailable blocked) {
            String profileSha = null;
            try {
                var ready = runStarts.readiness(trialSnapshot.id(), false);
                profileSha = ready.runtimeProfileSha256();
            } catch (RuntimeException ignored) {}
            if (blocked.gate() == RunStarts.Gate.RUNTIME_EVIDENCE_MISSING && runtimeVerification != null) {
                runtimeVerification.enqueueForSystem(trialSnapshot.id(), "ADAPTIVE", summary.createdBy());
            }
            sessions.markWaiting(sessionId, trialSnapshot.id(), blocked.gate().name(), blocked.getMessage(), profileSha);
        } catch (ExperimentDrafts.Problem problem) {
            sessions.markWaiting(sessionId, trialSnapshot.id(), "TRIAL_BLOCKED_" + problem.status(), problem.getMessage(), null);
        }
        return sessions.get(sessionId);
    }
}
