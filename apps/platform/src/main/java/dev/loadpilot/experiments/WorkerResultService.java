package dev.loadpilot.experiments;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.integrations.k6.*;
import dev.loadpilot.measurements.*;
import io.kubernetes.client.openapi.models.V1Job;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.*;

/** Scoped final collection for whole-run summaries and post-warm-up measurement verdicts. */
@Service
public class WorkerResultService {
    private static final Logger log = LoggerFactory.getLogger(WorkerResultService.class);
    private final RunIntents runs;
    private final ExecutionPlans plans;
    private final ExecutionClusterClients clients;
    private final RunResults results;
    private final ObjectMapper json;
    private final ExperimentSnapshots.Store snapshots;
    private final MeasurementService measurements;
    private final ResourceDiagnostics resources;
    private final ResourceWindowCollector resourceCollector;
    private final GeneratorHealthCollector generator;

    public WorkerResultService(RunIntents runs, ExecutionPlans plans, ExecutionClusterClients clients, RunResults results, ObjectMapper json) {
        this(runs, plans, clients, results, json, null, null, null, null, null);
    }

    public WorkerResultService(RunIntents runs, ExecutionPlans plans, ExecutionClusterClients clients, RunResults results,
                               ObjectMapper json, ExperimentSnapshots.Store snapshots, MeasurementService measurements, ResourceDiagnostics resources) {
        this(runs, plans, clients, results, json, snapshots, measurements, resources, null, null);
    }

    @Autowired
    public WorkerResultService(RunIntents runs, ExecutionPlans plans, ExecutionClusterClients clients, RunResults results,
                               ObjectMapper json, ExperimentSnapshots.Store snapshots, MeasurementService measurements,
                               ResourceDiagnostics resources, @Autowired(required = false) ResourceWindowCollector resourceCollector,
                               @Autowired(required = false) GeneratorHealthCollector generator) {
        this.generator = generator;
        this.resources = resources;
        this.resourceCollector = resourceCollector;
        this.runs = runs;
        this.plans = plans;
        this.clients = clients;
        this.results = results;
        this.json = json;
        this.snapshots = snapshots;
        this.measurements = measurements;
    }

    /**
     * Collects immutable whole-run results and, for completed runs, captures bounded completed-pod
     * logs under a dedicated Access.METRICS scope to evaluate and persist the deterministic SLO verdict.
     * Retries can still complete measurement capture when whole-run evidence is already saved.
     * Returns null only when a complete terminal Job read verifies that there are no worker Pods.
     */
    @Transactional(propagation = Propagation.NEVER)
    public RunResults.Saved collect(UUID runId) {
        var existing = results.saved(runId);
        boolean needsMeasurement = measurements != null && snapshots != null && measurements.find(runId) == null;
        if (existing != null && !needsMeasurement) return existing;

        var run = runs.get(runId);
        if (!run.status().terminal() || run.workerUid() == null)
            throw new ExperimentDrafts.Problem(409, "A terminal run with a bound worker is required for final results.");
        if (existing != null && run.status() != RunLifecycle.Status.COMPLETED) return existing;

        var plan = plans.get(runId);
        var binding = plans.clusterBinding(runId);
        var job = plans.workerJob(run);
        if (run.operations().stream().noneMatch(op -> op.kind().equals("SUBMIT") && op.id().equals(plan.submitOperationId()) && op.status().equals("CONFIRMED")))
            throw new ExperimentDrafts.Problem(409, "Confirmed submission is required for final results.");
        var ticket = new RunDispatch.Ticket(run.id(), run.snapshotId(), run.revision(), run.attemptId(), run.shardId(), plan.submitOperationId(), run.workerName(), run.maximumSeconds(), run.deadlineAt());
        var readScope = new ExecutionClusterClients.Scope(run.targetId(), binding.connectionRevision(), binding.namespace(), run.workerName(), run.workerUid(), ExecutionClusterClients.Access.READ);

        K6TerminalSummary.Collected collected = null;
        KubernetesWorkerLogs.PodIdentity terminatedPod = null;
        boolean captureMeasurement = needsMeasurement && run.status() == RunLifecycle.Status.COMPLETED;
        try (var session = clients.openBound(readScope, binding); var collector = new KubernetesWorkerCollector(session.client())) {
            if (existing == null) {
                var finalRead = collector.collectFinalWithPod(ticket, job, run.workerUid(), json, captureMeasurement);
                if (finalRead == null) return null;
                collected = finalRead.collected();
                terminatedPod = finalRead.terminatedPod();
            } else if (captureMeasurement) {
                terminatedPod = collector.terminatedPod(ticket, job, run.workerUid());
            }
        }

        var saved = existing != null ? existing : results.record(runId, run.revision(), run.workerUid(), collected);
        if (!needsMeasurement || run.status() != RunLifecycle.Status.COMPLETED) {
            return saved;
        }

        collectAndPersistMeasurement(run, saved, binding, job, ticket, terminatedPod);
        return saved;
    }

    private void collectAndPersistMeasurement(
            RunIntents.Run run,
            RunResults.Saved saved,
            ExecutionClusterClients.Binding binding,
            V1Job job,
            RunDispatch.Ticket ticket,
            KubernetesWorkerLogs.PodIdentity terminatedPod) {
        var snap = snapshots.get(run.snapshotId());
        var inputs = snap.inputs();
        if (inputs.sloPolicy() == null) {
            return;
        }
        Double reqRate = inputs.measurementRate() != null ? inputs.measurementRate().doubleValue() : null;
        Instant startedAt = saved.evidence().startedAt();
        Instant finishedAt = saved.evidence().finishedAt();

        var summary = saved.evidence().summary();
        if (summary != null && summary.measured() != null) {
            persistWindow(run, inputs, reqRate, K6MeasuredPhase.window(summary, startedAt, finishedAt,
                    inputs.settings().warmupSeconds(), inputs.measurementSeconds(), inputs.measurementRate()),
                    K6MeasuredPhase.endpoints(summary, inputs.scenario().script().source()));
            return;
        }
        var arguments = job.getSpec().getTemplate().getSpec().getContainers().getFirst().getArgs();
        if (arguments != null && !arguments.contains("json=-")) {
            persistCaptureFailure(run, inputs, reqRate, startedAt, finishedAt, "The worker ended without a usable k6 summary.");
            return;
        }

        if (terminatedPod == null) {
            log.warn("measurement_capture_unavailable run_id={} reason=pod_missing_before_log_read", run.id());
            persistCaptureFailure(run, inputs, reqRate, startedAt, finishedAt,
                    "Completed worker Pod was no longer present when post-warm-up log capture ran.");
            return;
        }

        var logScope = new ExecutionClusterClients.Scope(run.targetId(), binding.connectionRevision(), binding.namespace(),
                run.workerName(), run.workerUid(), ExecutionClusterClients.Access.METRICS);
        String completedLogs;
        try (var logSession = clients.openCompletedWorkerLogs(logScope, binding, terminatedPod)) {
            if (logSession == null) {
                // Unstubbed mock client in unit/protocol tests that do not exercise completed-log capture.
                return;
            }
            try (var reader = new KubernetesWorkerLogs(logSession.client(), json)) {
                completedLogs = reader.readCompletedLogs(ticket, job, terminatedPod);
            }
        } catch (ExecutionClusterClients.Problem denied) {
            if (denied.status() == 403 || denied.status() == 409) {
                log.warn("measurement_capture_denied run_id={} status={} reason=cluster_scope_rejected", run.id(), denied.status());
                persistCaptureFailure(run, inputs, reqRate, startedAt, finishedAt,
                        "Completed worker log capture was denied by execution cluster scope (HTTP " + denied.status() + ").");
                return;
            }
            log.warn("measurement_capture_retryable run_id={} status={} reason=cluster_client_unavailable", run.id(), denied.status());
            throw denied;
        } catch (KubernetesWorkerCollector.Problem failed) {
            if (failed.status() == 403 || failed.status() == 404) {
                log.warn("measurement_capture_terminal run_id={} status={} reason=pod_log_unavailable", run.id(), failed.status());
                persistCaptureFailure(run, inputs, reqRate, startedAt, finishedAt, failed.getMessage());
                return;
            }
            log.warn("measurement_capture_retryable run_id={} status={} reason=transient_log_read_failure", run.id(), failed.status());
            throw failed;
        }

        persistWindow(run, inputs, reqRate, new K6MeasurementWindow(json).parse(
                completedLogs, startedAt, finishedAt,
                inputs.settings().warmupSeconds(), inputs.measurementSeconds()), null);
    }

    private void persistWindow(RunIntents.Run run, ExperimentSnapshots.Inputs inputs, Double reqRate, K6MeasurementWindow.ParsedWindow parsed,
                               List<EndpointResult> endpoints) {
        var evidence = parsed.toEvidence(
                run.id(), run.attemptId(), run.shardId(), run.snapshotId(),
                inputs.measurementSeconds(), reqRate, inputs.loadUnit(), Instant.now()).withEndpoints(parsed.complete() ? endpoints : null);
        if (inputs.sloPolicy().resourceConditions() != null && !inputs.sloPolicy().resourceConditions().isEmpty()) {
            ResourceWindowCollector.WindowSummary windowSummary = resourceCollector != null
                    ? resourceCollector.aggregateWindow(run.id(), run.attemptId(), inputs.target(),
                            evidence.windowStartAt(), evidence.windowEndAt())
                    : null;
            if (windowSummary != null && windowSummary.valid()) {
                evidence = evidence.withResourceWindow(
                        windowSummary.maxCpuMillicores(),
                        windowSummary.maxMemoryMib(),
                        windowSummary.source(),
                        true,
                        true);
            } else {
                String diag = windowSummary != null && windowSummary.totalSampleCount() > 0
                        ? windowSummary.diagnostic()
                        : resources != null ? resources.inspect(inputs.target()).description()
                        : "PodMetrics check UNAVAILABLE. No resource maximum over the measurement window was captured.";
                evidence = evidence.withResourceDiagnostic(diag);
            }
        }
        var bounds = inputs.executionBounds();
        var health = generator == null || !parsed.complete()
                ? GeneratorHealth.unknown("Generator usage could not be matched to a complete measurement window.")
                : generator.summarize(run.id(), run.attemptId(), evidence.windowStartAt(), evidence.windowEndAt(), bounds);
        evidence = evidence.withGeneratorHealth(health.withVirtualUsers(parsed.peakAllocatedVUs(),
                bounds == null ? null : bounds.maximumVUs(), parsed.complete() ? parsed.droppedIterations() : null));
        var verdict = measurements.evaluateAndPersist(run.id(), evidence, ValidityPolicy.defaults(), "worker-results");
        if (!parsed.complete()) {
            log.warn("measurement_window_incomplete run_id={} outcome={} note={}", run.id(), verdict.outcome(), parsed.note());
        } else {
            log.info("measurement_verdict_persisted run_id={} outcome={} requests={}", run.id(), verdict.outcome(), parsed.totalRequests());
        }
    }

    private void persistCaptureFailure(
            RunIntents.Run run,
            ExperimentSnapshots.Inputs inputs,
            Double reqRate,
            Instant startedAt,
            Instant finishedAt,
            String reason) {
        Instant windowStart = startedAt == null ? null : startedAt.plusSeconds(inputs.settings().warmupSeconds());
        Instant windowEnd = windowStart == null ? finishedAt : windowStart.plusSeconds(inputs.measurementSeconds());
        var evidence = new MeasurementEvidence(
                run.id(), run.attemptId(), run.shardId(), run.snapshotId(),
                K6MeasurementWindow.SOURCE, K6MeasurementWindow.SCOPE,
                windowStart, windowEnd, Instant.now(),
                false,
                (double) inputs.measurementSeconds(),
                0.0,
                0L,
                reqRate,
                inputs.loadUnit(),
                null,
                0L, 0L, 0L, 0L,
                false, null, null,
                null, null, null,
                null, null, null,
                false, false,
                null, null, reason
        );
        measurements.evaluateAndPersist(run.id(), evidence, ValidityPolicy.defaults(), "worker-results");
    }
}
