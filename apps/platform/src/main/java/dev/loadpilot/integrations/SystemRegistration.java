package dev.loadpilot.integrations;

import dev.loadpilot.targets.Target;
import dev.loadpilot.targets.TargetInput;
import dev.loadpilot.targets.TargetStore;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

/** Account, destination and certificate policy remain identical to the existing connection flow. */
@Service
public class SystemRegistration {
    public record Input(@NotNull @Valid TargetInput system, @Valid ConnectionInput connection,
                        @Valid ConnectionApi.ExecutionCredential worker) {
        public Input(TargetInput system, ConnectionInput connection) { this(system, connection, null); }
        @Override public String toString() { return "SystemRegistration.Input[credentials=redacted]"; }
    }
    private final TargetStore targets;
    private final ConnectionStore connections;
    private final SecretCipher cipher;
    private final WorkerCredentialVerifier verifier;
    private final TransactionTemplate transactions;
    public SystemRegistration(TargetStore targets, ConnectionStore connections, SecretCipher cipher,
                              WorkerCredentialVerifier verifier, TransactionTemplate transactions) {
        this.targets = targets; this.connections = connections; this.cipher = cipher;
        this.verifier = verifier; this.transactions = transactions;
    }
    public Target register(Input input, String actor) {
        var system = input.system();
        var connection = input.connection();
        var worker = input.worker();
        if (system.revision() != null || (system.credentialRef() != null && !system.credentialRef().isEmpty())
                || (system.monitoringRef() != null && !system.monitoringRef().isEmpty())
                || (connection == null && worker == null))
            throw ConnectionProblem.invalid();
        if (connection != null && (connection.revision() != 0 || connection.targetRevision() != 1))
            throw ConnectionProblem.invalid();
        if (worker != null && (worker.version() != 0 || worker.targetRevision() != 1))
            throw ConnectionProblem.invalid();
        String workerEndpoint = null;
        WorkerCredentialVerifier.Identity workerIdentity = null;
        if (worker != null) {
            if (!cipher.available()) throw ConnectionProblem.unavailable();
            workerEndpoint = connections.validateWorkerEndpoint(worker.url(), worker.ca());
            try {
                workerIdentity = verifier.verify(workerEndpoint, worker.ca(), worker.token(), worker.namespace(), null);
            } catch (WorkerCredentialVerifier.Failure failure) {
                throw new ConnectionProblem(failure.state() == WorkerCredentialVerifier.State.BUSY ? 429 : 422,
                        "WORKER_" + failure.state().name(), failure.getMessage());
            }
        }
        final String resolvedWorkerEndpoint = workerEndpoint;
        final WorkerCredentialVerifier.Identity resolvedWorkerIdentity = workerIdentity;
        return transactions.execute(status -> {
            Target target = targets.create(system, actor);
            if (connection != null) connections.save(target.id(), connection, actor);
            Target current = targets.get(target.id());
            if (worker != null) {
                var bound = new ConnectionApi.ExecutionCredential(0, current.revision(), worker.url(), worker.ca(),
                        worker.namespace(), worker.token(), worker.scopeAcknowledged());
                connections.saveExecutionCredential(target.id(), bound, resolvedWorkerEndpoint, resolvedWorkerIdentity, false, actor);
            }
            return current;
        });
    }
}
