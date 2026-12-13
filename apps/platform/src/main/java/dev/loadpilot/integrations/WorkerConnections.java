package dev.loadpilot.integrations;

import dev.loadpilot.integrations.WorkerCredentialVerifier.Check;
import dev.loadpilot.integrations.WorkerCredentialVerifier.State;
import dev.loadpilot.integrations.k6.ExecutionClusterClients;
import dev.loadpilot.integrations.k6.ExecutionRuntimePolicy;
import java.net.InetAddress;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import org.springframework.stereotype.Service;

/** Verifies external credentials outside database transactions, then persists with a version check. */
@Service
public class WorkerConnections {
    private static final Set<String> REQUIRED_GRANT_OPERATIONS = Set.of("READ", "STOP", "PREPARE", "METRICS",
            "ACTIVATE", "RECOVER", "RUNTIME", "PROBE_READ");
    private final ConnectionStore store;
    private final ExecutionClusterClients clusters;
    private final ExecutionRuntimePolicy runtime;
    private final WorkerCredentialVerifier verifier;

    public WorkerConnections(ConnectionStore store, ExecutionClusterClients clusters, ExecutionRuntimePolicy runtime, WorkerCredentialVerifier verifier) {
        this.store = store;
        this.clusters = clusters;
        this.runtime = runtime;
        this.verifier = verifier;
    }

    ConnectionStore.View save(UUID target, ConnectionApi.ExecutionCredential input, String actor) {
        var prior = store.directWorkerView(target);
        if ((prior == null ? 0 : prior.version()) != input.version()) throw ConnectionProblem.conflict();
        var url = store.validateWorkerEndpoint(input.url(), input.ca());
        List<InetAddress> pinned = null;
        if (ConnectionStore.sameWorkerEndpoint(prior, input, url)) {
            try {
                pinned = clusters.workerCheckAddresses(clusters.binding(target, input.namespace()));
            } catch (ExecutionClusterClients.Problem unavailable) {
                // A replacement can be saved before updating the grant. Live recovery requires an unchanged valid binding.
            }
        }
        try {
            var user = verifier.verify(url, input.ca(), input.token(), input.namespace(), pinned);
            return store.saveExecutionCredential(target, input, url, user, pinned != null, actor);
        } catch (WorkerCredentialVerifier.Failure failure) {
            throw new ConnectionProblem(failure.state() == State.BUSY ? 429 : 422,
                    "WORKER_" + failure.state().name(), failure.getMessage());
        }
    }

    public Check check(UUID target) {
        return check(target, false);
    }

    Check checkAndRemember(UUID target) {
        return check(target, true);
    }

    private Check check(UUID target, boolean rememberMigratedIdentity) {
        var worker = store.view(target).worker();
        if (worker == null) return new Check(State.NOT_CONFIGURED);
        try {
            var namespace = runtime.current().namespace();
            var binding = clusters.binding(target, namespace);
            if (!binding.operations().containsAll(REQUIRED_GRANT_OPERATIONS))
                return new Check(State.SCOPE_DENIED, "The execution grant is missing required worker operations.");
            var address = clusters.workerCheckAddresses(binding);
            var material = store.kubernetesMaterial(target);
            if (material == null || material.revision() != binding.connectionRevision()
                    || !material.url().equals(worker.url()) || !material.ca().equals(worker.ca())) return new Check(State.GRANT_STALE);
            java.time.Instant tokenExp = JwtExpiry.extractExpiry(material.token());
            java.time.Instant now = java.time.Instant.now();
            if (tokenExp != null && !tokenExp.isAfter(now)) {
                return new Check(State.AUTHENTICATION_FAILED,
                        "The saved worker token expired at " + tokenExp + " UTC. Renew it in service worker settings.",
                        tokenExp, false);
            }
            var identity = verifier.verify(material.url(), material.ca(), material.token(), namespace, address);
            if (worker.accountUid() != null && (!identity.name().equals(worker.accountName()) || !identity.uid().equals(worker.accountUid())))
                return new Check(State.IDENTITY_MISMATCH);
            if (rememberMigratedIdentity && worker.legacy() && worker.accountUid() == null)
                store.recordMigratedWorkerIdentity(target, worker, namespace, identity);
            boolean expiringSoon = tokenExp != null && tokenExp.isBefore(now.plusSeconds(900));
            String readyMessage = expiringSoon
                    ? "Worker credential passed, but its token expires soon (" + tokenExp + " UTC). Renew it before starting a long run."
                    : State.READY.message();
            return new Check(State.READY, readyMessage, tokenExp, expiringSoon);
        } catch (ExecutionClusterClients.Problem failure) {
            return new Check(failure.status() == 409 ? State.GRANT_STALE
                    : failure.status() == 403 ? State.SCOPE_DENIED : State.NOT_CONFIGURED);
        } catch (ExecutionRuntimePolicy.Problem failure) {
            return new Check(State.NOT_CONFIGURED);
        } catch (ConnectionProblem failure) {
            return new Check(State.CREDENTIAL_UNAVAILABLE);
        } catch (WorkerCredentialVerifier.Failure failure) {
            return new Check(failure.state(), failure.getMessage());
        }
    }
}
