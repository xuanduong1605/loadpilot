package dev.loadpilot.experiments;

import com.fasterxml.jackson.annotation.JsonInclude;
import dev.loadpilot.integrations.WorkerConnections;
import dev.loadpilot.integrations.WorkerCredentialVerifier;
import dev.loadpilot.integrations.k6.ExecutionClusterClients;
import dev.loadpilot.integrations.k6.ExecutionRuntimePolicy;
import dev.loadpilot.integrations.k6.ExecutionSourcePolicy;
import dev.loadpilot.integrations.k6.RuntimeAdmission;
import dev.loadpilot.scenarios.ScriptParser;
import dev.loadpilot.shared.HttpRequestLog;
import java.time.Instant;
import java.util.List;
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
        INVALID_SCRIPT_POLICY("The approved script does not meet this experiment's execution source requirements."),
        INVALID_WORKER_BINDING("The execution cluster grant or destination binding is not valid for this snapshot."),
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
            Instant runtimeRunBudgetDeadline,
            @JsonInclude(JsonInclude.Include.NON_NULL) List<ScriptParser.Finding> scriptFindings
    ) {
        public Readiness(Gate gate, String message, UUID existingRunId, WorkerCredentialVerifier.State workerState,
                         Instant workerTokenExpiresAt, boolean workerTokenExpiringSoon,
                         String runtimeProfileSha256, Instant runtimeEvidenceValidUntil,
                         String runtimeEvidenceFailureKind, Integer runtimeEvidenceVerifiedNodes,
                         Instant runtimeRunBudgetDeadline) {
            this(gate, message, existingRunId, workerState, workerTokenExpiresAt, workerTokenExpiringSoon,
                    runtimeProfileSha256, runtimeEvidenceValidUntil, runtimeEvidenceFailureKind,
                    runtimeEvidenceVerifiedNodes, runtimeRunBudgetDeadline, null);
        }
        public Readiness(Gate gate, String message, UUID existingRunId, WorkerCredentialVerifier.State workerState) {
            this(gate, message, existingRunId, workerState, null, false, null, null, null, null, null, null);
        }
        public Readiness(Gate gate, String message, UUID existingRunId, WorkerCredentialVerifier.State workerState,
                         Instant workerTokenExpiresAt, boolean workerTokenExpiringSoon,
                         String runtimeProfileSha256, Instant runtimeEvidenceValidUntil) {
            this(gate, message, existingRunId, workerState, workerTokenExpiresAt, workerTokenExpiringSoon,
                    runtimeProfileSha256, runtimeEvidenceValidUntil, null, null, null, null);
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
    private final ExecutionSourcePolicy sourcePolicy;
    @Autowired(required = false)
    private RuntimeVerificationService runtimeVerification;
    @Autowired(required = false)
    private ExecutionRuntimePolicy runtimePolicy;

    public RunStarts(RunIntents runs, StartWorkflows workflows, RuntimeAdmission admission,
                     ExperimentSnapshots.Store snapshots, WorkerConnections workers,
                     boolean monitoring) {
        this(runs, workflows, admission, snapshots, workers, null, null, monitoring);
    }

    @Autowired
    public RunStarts(RunIntents runs, StartWorkflows workflows, RuntimeAdmission admission,
                     ExperimentSnapshots.Store snapshots, WorkerConnections workers,
                     RuntimeProbeScopeApi probeScope,
                     @Autowired(required = false) ExecutionSourcePolicy sourcePolicy,
                     @Value("${platform.execution.monitor-enabled:false}") boolean monitoring) {
        this.runs=runs;this.workflows=workflows;this.admission=admission;this.monitoring=monitoring;this.snapshots=snapshots;this.workers=workers;this.probeScope=probeScope;this.sourcePolicy=sourcePolicy;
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
        if (gate != Gate.READY || (!repeat && existingRunId != null)) {
            String message = gate == Gate.RUNTIME_ADMISSION_UNCONFIGURED && admission.unavailabilityReason() != null
                    ? admission.unavailabilityReason() : gate.message();
            String failureKind = gate == Gate.RUNTIME_ADMISSION_UNCONFIGURED && admission.unavailabilityReason() != null
                    ? "TRUST_CONFIG_INVALID" : null;
            return new Readiness(gate, message, existingRunId, null, null, false, null, null, failureKind, null, null);
        }
        var snapshot = snapshots.get(snapshotId);
        var worker = workers.check(snapshot.inputs().target().id());
        if (worker.state() != WorkerCredentialVerifier.State.READY)
            return new Readiness(Gate.WORKER_CONNECTION_NOT_READY, worker.message(), null, worker.state(), worker.tokenExpiresAt(), worker.expiringSoon(), null, null);
        boolean sourceVerified = false;
        if (sourcePolicy != null) {
            try {
                sourcePolicy.verify(snapshot.inputs());
                sourceVerified = true;
            } catch (ExecutionSourcePolicy.Violation violation) {
                return new Readiness(Gate.INVALID_SCRIPT_POLICY, violation.getMessage(), null, worker.state(),
                        worker.tokenExpiresAt(), worker.expiringSoon(), null, null,
                        violation.primaryCode(), null, null, violation.findings());
            } catch (ExperimentDrafts.Problem problem) {
                if (problem.status() == 400 || problem.status() == 409) throw problem;
                return new Readiness(Gate.INVALID_SCRIPT_POLICY, problem.getMessage(), null, worker.state(),
                        worker.tokenExpiresAt(), worker.expiringSoon(), null, null,
                        "SCRIPT_POLICY", null, null, null);
            }
        }
        String profileHash = null;
        Instant evidenceValidUntil = null;
        Instant runBudgetDeadline = null;
        Integer verifiedNodes = null;
        if (probeScope != null && admission.checksProfileOnReadiness()) {
            try {
                var plan = probeScope.preparePreflightPlan(snapshot, !sourceVerified);
                var preflight = admission.preflight(plan);
                profileHash = preflight.profileSha256();
                evidenceValidUntil = preflight.validUntil();
                runBudgetDeadline = preflight.runBudgetDeadline();
                verifiedNodes = preflight.verifiedNodes();
                if (!preflight.ready()) {
                    return new Readiness(Gate.RUNTIME_EVIDENCE_MISSING, preflight.reason(), null, worker.state(),
                            worker.tokenExpiresAt(), worker.expiringSoon(), profileHash, evidenceValidUntil,
                            preflight.failureKind(), verifiedNodes, runBudgetDeadline);
                }
            } catch (ExecutionSourcePolicy.Violation violation) {
                return new Readiness(Gate.INVALID_SCRIPT_POLICY, violation.getMessage(), null, worker.state(),
                        worker.tokenExpiresAt(), worker.expiringSoon(), null, null,
                        violation.primaryCode(), null, null, violation.findings());
            } catch (ExecutionClusterClients.Problem binding) {
                return new Readiness(Gate.INVALID_WORKER_BINDING, binding.getMessage(), null, worker.state(),
                        worker.tokenExpiresAt(), worker.expiringSoon(), null, null,
                        "WORKER_BINDING_INVALID", null, null, null);
            } catch (ExperimentDrafts.Problem problem) {
                if (problem.status() == 400 || problem.status() == 409) {
                    throw problem;
                }
                Gate failureGate = problem.status() == 422 ? Gate.INVALID_SCRIPT_POLICY : Gate.INVALID_WORKER_BINDING;
                return new Readiness(failureGate, problem.getMessage(), null, worker.state(),
                        worker.tokenExpiresAt(), worker.expiringSoon(), null, null,
                        failureGate.name(), null, null, null);
            } catch (RuntimeException unavailable) {
                return new Readiness(Gate.INVALID_WORKER_BINDING,
                        unavailable.getMessage() != null ? unavailable.getMessage() : Gate.INVALID_WORKER_BINDING.message(),
                        null, worker.state(), worker.tokenExpiresAt(), worker.expiringSoon(), null, null,
                        "SCOPE_REVIEW_FAILED", null, null, null);
            }
        }
        if (hasActiveVerificationLease()) {
            return new Readiness(Gate.RUNTIME_EVIDENCE_MISSING,
                    "Automatic signed runtime verification is currently probing the worker namespace. Wait for it to finish before starting.",
                    null, worker.state(), worker.tokenExpiresAt(), worker.expiringSoon(),
                    profileHash, evidenceValidUntil, "VERIFICATION_IN_PROGRESS", verifiedNodes, runBudgetDeadline);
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
        var snapshot = snapshots.get(input.snapshotId());
        var worker = workers.check(snapshot.inputs().target().id());
        if (worker.state() != WorkerCredentialVerifier.State.READY) {
            HttpRequestLog.recordReason("WORKER_" + worker.state().name());
            throw new Unavailable(Gate.WORKER_CONNECTION_NOT_READY, worker.message());
        }
        if (probeScope != null && admission.checksProfileOnReadiness()) {
            RuntimeAdmission.Preflight preflight;
            try {
                var plan = probeScope.preparePreflightPlan(snapshot, true);
                preflight = admission.preflight(plan);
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
        if (hasActiveVerificationLease()) {
            HttpRequestLog.recordReason("VERIFICATION_IN_PROGRESS");
            throw new Unavailable(Gate.RUNTIME_EVIDENCE_MISSING,
                    "Automatic signed runtime verification is currently probing the worker namespace. Wait for it to finish before starting.",
                    "ACTIVE_EGRESS_POLICY");
        }
        return workflows.reserve(input,actor); // Run/attempt/intent and queue entry commit together.
    }
    private boolean hasActiveVerificationLease() {
        if (runtimeVerification == null || runtimePolicy == null) return false;
        try {
            return runtimeVerification.hasActiveLeaseInNamespace(runtimePolicy.current().namespace());
        } catch (RuntimeException unconfigured) {
            return false;
        }
    }
}
