package dev.loadpilot.optimization;

import dev.loadpilot.experiments.ExperimentDrafts;
import dev.loadpilot.integrations.ConnectionProblem;
import dev.loadpilot.measurements.SloVerdict;
import dev.loadpilot.optimization.OptimizationModels.*;
import dev.loadpilot.optimization.OptimizationService.*;
import dev.loadpilot.workloads.WorkloadControlService;
import dev.loadpilot.workloads.WorkloadControlService.Steadiness;
import dev.loadpilot.workloads.WorkloadModels.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

/**
 * Moves every unfinished optimization forward, one saved step at a time, on a single thread.
 *
 * Any way out of the search leads to RESTORING, and a session leaves RESTORING only when the original settings are
 * confirmed or a person has to look. A search is never resumed after a restart: the service is restored instead.
 * Only one process may change a service. Another one takes over only after the owner has been silent for a while.
 */
@Component
public class OptimizationRunner {
    public record Timing(Duration rollout, Duration waiting, Duration retry, Duration takeover) {
        static final Timing DEFAULT = new Timing(Duration.ofMinutes(5), Duration.ofMinutes(15), Duration.ofMinutes(1), Duration.ofMinutes(2));
    }

    private record Retry(int failures, Instant next) {}

    private static final Logger log = LoggerFactory.getLogger(OptimizationRunner.class);
    private static final int LEASE_SECONDS = 600;
    private static final String ACTOR = "optimizer";

    private final OptimizationService sessions;
    private final WorkloadControlService workloads;
    private final OptimizationService.TargetMutationAdapter access;
    private final TrialRuns trials;
    private final String owner;
    private final Timing timing;
    private final Map<UUID, Retry> retries = new ConcurrentHashMap<>();

    @Autowired
    public OptimizationRunner(OptimizationService sessions, WorkloadControlService workloads,
                              OptimizationService.TargetMutationAdapter access, TrialRuns trials) {
        this(sessions, workloads, access, trials, sessions.owner(), Timing.DEFAULT);
    }

    public OptimizationRunner(OptimizationService sessions, WorkloadControlService workloads,
                              OptimizationService.TargetMutationAdapter access, TrialRuns trials, String owner, Timing timing) {
        this.sessions = sessions; this.workloads = workloads; this.access = access; this.trials = trials; this.owner = owner; this.timing = timing;
    }

    public void tick() {
        for (UUID id : sessions.unfinished()) {
            try {
                advance(id);
            } catch (RuntimeException failed) {
                log.warn("optimization_step_failed session_id={} exception={}", id, failed.getClass().getSimpleName());
            }
        }
    }

    /** A person asks to try again, for example after putting a drifted setting back. */
    public SessionView retryRestore(UUID id, String actor) {
        var view = sessions.reopenRestore(id, actor);
        retries.remove(id);
        return view;
    }

    public void advance(UUID id) {
        var view = sessions.get(id);
        if (view.phase() == Phase.FINISHED) return;
        if (!owner.equals(view.progress().owner())) {
            if (!sessions.takeOver(id, view.progress().owner(), owner, timing.takeover())) return;
            if (view.active()) sessions.interrupt(id, "Loadpilot restarted during the search. Finished setups are kept.");
            view = sessions.get(id);
        }
        workloads.keepLease(view.summary().targetId(), view.workloadSession().fencingGeneration(), LEASE_SECONDS);
        if (view.phase() == Phase.RESTORING) {
            restore(view);
            return;
        }
        try {
            if (view.remainingSeconds(Instant.now()) <= 0) outOfTime(view);
            else step(view);
            if (view.progress().waitingReason() != null) sessions.clearWaiting(id);
        } catch (TrialRuns.NotYet wait) {
            var since = sessions.waiting(id, wait.getMessage());
            // Before the first change waiting harms nobody. After it, the service must not stay changed for long.
            boolean changed = view.workloadSession().appliedFields() != null;
            if (changed && since != null && since.plus(timing.waiting()).isBefore(Instant.now()))
                sessions.interrupt(id, "Stopped after waiting too long. " + wait.getMessage());
        } catch (ExperimentDrafts.Problem | ConnectionProblem | Stop refused) {
            sessions.interrupt(id, refused.getMessage());
        } catch (RuntimeException failed) {
            log.warn("optimization_search_failed session_id={} exception={}", id, failed.getClass().getSimpleName());
            sessions.interrupt(id, "Loadpilot could not continue the search.");
        }
    }

    private static final class Stop extends RuntimeException {
        Stop(String message) { super(message, null, false, false); }
    }

    private void step(SessionView view) {
        switch (view.phase()) {
            case PREPARING -> choose(view);
            case CHANGING -> confirmChange(view);
            case MEASURING -> measure(view);
            default -> { }
        }
    }

    private void choose(SessionView view) {
        UUID id = view.summary().id();
        var decision = view.summary().method() == Method.FULL_GRID ? FullGrid.decide(view.policy(), view.candidates())
                : CoordinateSearchOptimizer.decide(view.policy(), view.baseline(), view.candidates(), false);
        if (decision.action() == Action.STOP) {
            sessions.conclude(id, decision);
            return;
        }
        if (view.remainingSeconds(Instant.now()) < (long) view.progress().trialSeconds() * view.progress().matchingResults()) {
            outOfTime(view);
            return;
        }
        // Everything a test needs is checked before the service is touched.
        trials.requireReady(sessions.trialSnapshot(id), view.summary().createdBy());
        var spec = decision.nextCandidate();
        if (!sessions.beginSetup(id, spec, decision.reason())) return; // Stopped in the meantime.
        var workload = view.workloadSession();
        try (var port = open(view)) {
            var sent = workloads.beginCandidate(workload.id(), workload.fencingGeneration(),
                    ControlledFields.coupled(spec.replicas(), spec.cpuMillicores()), port, ACTOR);
            if (sent.mutationState() != MutationState.APPLYING) throw new Stop(sent.conflictReason());
        }
    }

    private void confirmChange(SessionView view) {
        var workload = view.workloadSession();
        try (var port = open(view)) {
            var seen = workloads.confirmCandidate(workload.id(), workload.fencingGeneration(), port, ACTOR, timing.rollout());
            switch (seen.mutationState()) {
                case APPLIED -> sessions.beginMeasuring(view.summary().id());
                case APPLYING -> { }
                case ROLLOUT_FAILED -> sessions.recordSetup(view, CandidateVerdict.ROLLOUT_FAILED, null, seen.conflictReason());
                default -> throw new Stop(seen.conflictReason());
            }
        }
    }

    private void measure(SessionView view) {
        UUID id = view.summary().id();
        String actor = view.summary().createdBy();
        var own = view.activeTrials();
        var open = own.isEmpty() || own.getLast().outcome() != null ? null : own.getLast();
        if (open == null) {
            if (view.remainingSeconds(Instant.now()) < view.progress().trialSeconds()) {
                outOfTime(view);
                return;
            }
            trials.requireReady(sessions.trialSnapshot(id), actor);
            requireUnchanged(view, true);
            open = sessions.openTrial(view);
            if (open == null) return; // Stopped in the meantime.
        }
        if (open.runId() == null) {
            var spec = view.progress().setup();
            String label = "Setup " + open.candidateIndex() + ", test " + open.trialIndex() + " (" + spec.replicas() + "x " + spec.cpuMillicores() + " mCPU)";
            sessions.attachRun(open.requestKey(), trials.start(sessions.trialSnapshot(id), open.requestKey(), label, actor));
            return;
        }
        var result = trials.result(open.runId());
        if (result == null) return;
        requireUnchanged(view, false);
        sessions.recordTrial(open.requestKey(), result);
        settle(sessions.get(id));
    }

    /** Best of 3 with the same rule as load levels: matching results decide, and invalid results are retried once. */
    private void settle(SessionView view) {
        var done = view.activeTrials();
        int needed = view.progress().matchingResults();
        for (var outcome : List.of(SloVerdict.Outcome.PASS, SloVerdict.Outcome.FAIL)) {
            var matching = done.stream().filter(t -> t.outcome() == outcome).toList();
            if (matching.size() < needed) continue;
            // Percentiles are never averaged. The slowest matching test represents the setup.
            var slowest = matching.stream().max(Comparator.comparing(Trial::latencyMs, Comparator.nullsFirst(Double::compareTo))).orElseThrow();
            sessions.recordSetup(view, outcome == SloVerdict.Outcome.PASS ? CandidateVerdict.PASS : CandidateVerdict.FAIL, slowest,
                    matching.size() + " of " + done.size() + " tests agree. " + (slowest.note() == null ? "" : slowest.note()));
            return;
        }
        if (done.stream().filter(t -> t.outcome() == SloVerdict.Outcome.INSUFFICIENT_DATA).count() > 1)
            sessions.recordSetup(view, CandidateVerdict.INSUFFICIENT_DATA, null, "Two tests had no valid result.");
    }

    private void requireUnchanged(SessionView view, boolean ready) {
        Steadiness seen;
        try (var port = open(view)) {
            seen = workloads.steadiness(view.workloadSession(), port);
        } catch (IllegalStateException unreachable) {
            throw new TrialRuns.NotYet("The cluster could not be read.");
        }
        if (seen == Steadiness.CHANGED) throw new Stop("Someone else changed the service during the search, so its tests cannot be compared.");
        if (ready && seen == Steadiness.NOT_READY) throw new TrialRuns.NotYet("Waiting until all pods are ready again.");
    }

    private void outOfTime(SessionView view) {
        sessions.conclude(view.summary().id(), CoordinateSearchOptimizer.outOfTime(view.policy(), view.candidates()));
    }

    private void restore(SessionView view) {
        UUID id = view.summary().id();
        var retry = retries.get(id);
        if (retry != null && retry.next().isAfter(Instant.now())) return;
        for (var trial : view.trials()) {
            if (trial.outcome() != null) continue;
            try {
                trials.stop(trial.requestKey(), ACTOR);
            } catch (RuntimeException failed) {
                log.warn("optimization_test_stop_failed session_id={} exception={}", id, failed.getClass().getSimpleName());
            }
        }
        var workload = view.workloadSession();
        WorkloadControlService.SessionView seen;
        if (workload.appliedFields() == null) {
            seen = workloads.restore(workload.id(), workload.fencingGeneration(), null, ACTOR, timing.rollout());
        } else {
            try (var port = open(view)) {
                seen = workloads.restore(workload.id(), workload.fencingGeneration(), port, ACTOR, timing.rollout());
            } catch (ConnectionProblem noAccess) {
                seen = workloads.restoreUnavailable(workload, noAccess.getMessage());
            }
        }
        boolean needsPerson = seen.mutationState() == MutationState.DRIFT_DETECTED && seen.restorationState() != RestorationState.RESTORED;
        boolean finished = needsPerson || seen.restorationState() == RestorationState.RESTORED;
        sessions.recordRestoration(id, seen.restorationState(), finished);
        if (finished || seen.restorationState() == RestorationState.RUNNING) {
            retries.remove(id);
            return;
        }
        int failures = retry == null ? 1 : retry.failures() + 1;
        retries.put(id, new Retry(failures, Instant.now().plus(timing.retry().multipliedBy(Math.min(15, failures)))));
    }

    private WorkloadPort open(SessionView view) {
        var scope = view.workloadSession().scope();
        return access.openPort(view.summary().targetId(), scope.namespace(), scope.deployment(), scope.container(), view.workloadSession().workloadUid());
    }
}
