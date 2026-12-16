package dev.loadpilot.experiments;

import dev.loadpilot.integrations.WorkerConnections;
import dev.loadpilot.integrations.WorkerCredentialVerifier;
import dev.loadpilot.integrations.k6.ExecutionClusterClients;
import dev.loadpilot.integrations.k6.RuntimeAdmission;
import dev.loadpilot.shared.HttpRequestLog;
import java.time.Instant;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.*;

@Service
public class RunStarts {
    public enum Gate {
        READY("The request can be queued for runtime checks."),
        MONITOR_DISABLED("Background execution monitoring is disabled. Ask the deployment operator to configure and enable it."),
        RUNTIME_ADMISSION_UNCONFIGURED("Runtime admission is not configured. Ask the deployment operator to configure signed runtime evidence."),
        RUNTIME_EVIDENCE_MISSING("Signed runtime evidence for this execution profile is missing or expired. Publish fresh signed probes before starting."),
        WORKER_CONNECTION_NOT_READY("The worker connection failed its readiness check.");

        private final String message;
        Gate(String message) { this.message = message; }
        public String message() { return message; }
    }
    public record Readiness(
            Gate gate,
            String message,
            UUID existingRunId,
            WorkerCredentialVerifier.State workerState,
            Instant workerTokenExpiresAt,
            boolean workerTokenExpiringSoon,
            String runtimeProfileSha256,
            Instant runtimeEvidenceValidUntil,
            String runtimeEvidenceFailureKind,
            Integer runtimeEvidenceVerifiedNodes,
            Instant runtimeRunBudgetDeadline
    ) {
        public Readiness(Gate gate, String message, UUID existingRunId, WorkerCredentialVerifier.State workerState) {
            this(gate, message, existingRunId, workerState, null, false, null, null, null, null, null);
        }
        public Readiness(Gate gate, String message, UUID existingRunId, WorkerCredentialVerifier.State workerState,
                         Instant workerTokenExpiresAt, boolean workerTokenExpiringSoon,
                         String runtimeProfileSha256, Instant runtimeEvidenceValidUntil) {
            this(gate, message, existingRunId, workerState, workerTokenExpiresAt, workerTokenExpiringSoon,
                    runtimeProfileSha256, runtimeEvidenceValidUntil, null, null, null);
        }
        public Readiness(Gate gate, String message, UUID existingRunId, WorkerCredentialVerifier.State workerState,
                         Instant workerTokenExpiresAt, boolean workerTokenExpiringSoon,
                         String runtimeProfileSha256, Instant runtimeEvidenceValidUntil, String runtimeEvidenceFailureKind) {
            this(gate, message, existingRunId, workerState, workerTokenExpiresAt, workerTokenExpiringSoon,
                    runtimeProfileSha256, runtimeEvidenceValidUntil, runtimeEvidenceFailureKind, null, null);
        }
        public Readiness(Gate gate, String message, UUID existingRunId, WorkerCredentialVerifier.State workerState,
                         Instant workerTokenExpiresAt, boolean workerTokenExpiringSoon,
                         String runtimeProfileSha256, Instant runtimeEvidenceValidUntil, String runtimeEvidenceFailureKind,
                         Integer runtimeEvidenceVerifiedNodes) {
            this(gate, message, existingRunId, workerState, workerTokenExpiresAt, workerTokenExpiringSoon,
                    runtimeProfileSha256, runtimeEvidenceValidUntil, runtimeEvidenceFailureKind, runtimeEvidenceVerifiedNodes, null);
        }
    }
    public static class Unavailable extends RuntimeException {
        private final Gate gate;
        private final String detail;
        Unavailable(Gate gate) { this(gate, gate.message(), null); }
        Unavailable(Gate gate, String message) { this(gate, message, null); }
        Unavailable(Gate gate, String message, String detail) { super(message); this.gate = gate; this.detail = detail; }
        public Gate gate() { return gate; }
        public String detail() { return detail; }
    }
    private final RunIntents runs;private final StartWorkflows workflows;private final RuntimeAdmission admission;private final boolean monitoring;
    private final ExperimentSnapshots.Store snapshots;
    private final WorkerConnections workers;
    private final RuntimeProbeScopeApi probeScope;

    public RunStarts(RunIntents runs, StartWorkflows workflows, RuntimeAdmission admission,
                     ExperimentSnapshots.Store snapshots, WorkerConnections workers,
                     boolean monitoring) {
        this(runs, workflows, admission, snapshots, workers, null, monitoring);
    }

    @Autowired
    public RunStarts(RunIntents runs, StartWorkflows workflows, RuntimeAdmission admission,
                     ExperimentSnapshots.Store snapshots, WorkerConnections workers,
                     RuntimeProbeScopeApi probeScope,
                     @Value("${platform.execution.monitor-enabled:false}") boolean monitoring) {
        this.runs=runs;this.workflows=workflows;this.admission=admission;this.monitoring=monitoring;this.snapshots=snapshots;this.workers=workers;this.probeScope=probeScope;
    }
    private Gate gate() {
        if (!monitoring) return Gate.MONITOR_DISABLED;
        return admission.available() ? Gate.READY : Gate.RUNTIME_ADMISSION_UNCONFIGURED;
    }
    public Readiness readiness(UUID snapshotId) {
        return readiness(snapshotId, false);
    }
    public Readiness readiness(UUID snapshotId, boolean repeat) {
        var existingRunId = runs.checkStartInputs(snapshotId, repeat);
        var gate = gate();
        if (gate != Gate.READY || (!repeat && existingRunId != null)) return new Readiness(gate, gate.message(), existingRunId, null);
        var worker = checkWorker(snapshotId);
        if (worker.state() != WorkerCredentialVerifier.State.READY)
            return new Readiness(Gate.WORKER_CONNECTION_NOT_READY, worker.message(), null, worker.state(), worker.tokenExpiresAt(), worker.expiringSoon(), null, null);
        String profileHash = null;
        Instant evidenceValidUntil = null;
        Instant runBudgetDeadline = null;
        Integer verifiedNodes = null;
        if (probeScope != null && admission.checksProfileOnReadiness()) {
            try {
                var review = probeScope.review(snapshotId);
                var preflight = admission.preflight(review.sourcePlan());
                profileHash = preflight.profileSha256();
                evidenceValidUntil = preflight.validUntil();
                runBudgetDeadline = preflight.runBudgetDeadline();
                verifiedNodes = preflight.verifiedNodes();
                if (!preflight.ready()) {
                    return new Readiness(Gate.RUNTIME_EVIDENCE_MISSING, preflight.reason(), null, worker.state(),
                            worker.tokenExpiresAt(), worker.expiringSoon(), profileHash, evidenceValidUntil,
                            preflight.failureKind(), verifiedNodes, runBudgetDeadline);
                }
            } catch (RuntimeException unavailable) {
                return new Readiness(Gate.RUNTIME_EVIDENCE_MISSING,
                        unavailable.getMessage() != null ? unavailable.getMessage() : Gate.RUNTIME_EVIDENCE_MISSING.message(),
                        null, worker.state(), worker.tokenExpiresAt(), worker.expiringSoon(), null, null, null, null, null);
            }
        }
        String readyMessage = worker.expiringSoon() ? worker.message() : gate.message();
        return new Readiness(gate, readyMessage, null, worker.state(), worker.tokenExpiresAt(), worker.expiringSoon(),
                profileHash, evidenceValidUntil, null, verifiedNodes, runBudgetDeadline);
    }
    @Transactional(propagation=Propagation.NEVER) public RunIntents.Run request(RunIntents.Start input,String actor){
        if(runs.findRequest(input.requestKey())!=null)return runs.reserve(input,actor); // Replay only; never adopt internal/legacy work.
        var gate = gate();
        if (gate != Gate.READY) {
            HttpRequestLog.recordReason(gate.name());
            throw new Unavailable(gate);
        }
        boolean repeat = Boolean.TRUE.equals(input.repeat());
        UUID existing = runs.checkStartInputs(input.snapshotId(), repeat);
        if (!repeat && existing != null) {
            return runs.reserve(input, actor); // Replays same requestKey or returns 409 under the reservation lock.
        }
        var worker = checkWorker(input.snapshotId());
        if (worker.state() != WorkerCredentialVerifier.State.READY) {
            HttpRequestLog.recordReason("WORKER_" + worker.state().name());
            throw new Unavailable(Gate.WORKER_CONNECTION_NOT_READY, worker.message());
        }
        if (probeScope != null && admission.checksProfileOnReadiness()) {
            RuntimeAdmission.Preflight preflight;
            try {
                var review = probeScope.review(input.snapshotId());
                preflight = admission.preflight(review.sourcePlan());
            } catch (ExperimentDrafts.Problem | ExecutionClusterClients.Problem problem) {
                throw problem;
            } catch (RuntimeException unavailable) {
                String message = unavailable.getMessage() != null ? unavailable.getMessage() : Gate.RUNTIME_EVIDENCE_MISSING.message();
                HttpRequestLog.recordReason("RUNTIME_UNAVAILABLE");
                throw new Unavailable(Gate.RUNTIME_EVIDENCE_MISSING, message, "RUNTIME_UNAVAILABLE");
            }
            if (!preflight.ready()) {
                String detail = preflight.failureKind() != null ? preflight.failureKind() : Gate.RUNTIME_EVIDENCE_MISSING.name();
                HttpRequestLog.recordReason(detail);
                throw new Unavailable(Gate.RUNTIME_EVIDENCE_MISSING,
                        preflight.reason() != null ? preflight.reason() : Gate.RUNTIME_EVIDENCE_MISSING.message(),
                        preflight.failureKind());
            }
        }
        return workflows.reserve(input,actor); // Run/attempt/intent and queue entry commit together.
    }
    private WorkerCredentialVerifier.Check checkWorker(UUID snapshotId) {
        return workers.check(snapshots.get(snapshotId).inputs().target().id());
    }
}
