package dev.loadpilot.integrations;

import com.fasterxml.jackson.annotation.JsonInclude;
import dev.loadpilot.audit.TargetAudit;
import dev.loadpilot.integrations.ChangeAccessVerifier.State;
import dev.loadpilot.targets.Target;
import dev.loadpilot.targets.TargetStore;
import io.kubernetes.client.openapi.ApiClient;
import java.io.IOException;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/** Stores the separate credential that may change one Deployment, and opens clients limited to it. */
@Service
public class ChangeAccess {
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record View(long version, State state, String message, String namespace, String deployment, String container,
                       String accountName, Instant tokenExpiresAt, Instant updatedAt) {}

    private record Stored(long version, String namespace, String deployment, String container, String url, String ca,
                          String sealedToken, String accountName, String accountUid, Instant expiresAt, Instant updatedAt) {
        boolean covers(String namespace, String deployment, String container) {
            return this.namespace.equals(namespace) && this.deployment.equals(deployment) && this.container.equals(container);
        }
        @Override public String toString() { return "Stored[credentials=redacted]"; }
    }

    private final JdbcTemplate db;
    private final TargetStore targets;
    private final ConnectionStore connections;
    private final SecretCipher cipher;
    private final EndpointPolicy policy;
    private final ChangeAccessVerifier verifier;
    private final TargetAudit audit;
    private final TransactionTemplate tx;

    public ChangeAccess(JdbcTemplate db, TargetStore targets, ConnectionStore connections, SecretCipher cipher, EndpointPolicy policy,
                        ChangeAccessVerifier verifier, TargetAudit audit, PlatformTransactionManager transactions) {
        this.db = db; this.targets = targets; this.connections = connections; this.cipher = cipher; this.policy = policy;
        this.verifier = verifier; this.audit = audit; this.tx = new TransactionTemplate(transactions);
    }

    /** What is saved, without contacting the cluster. READY here means usable, not freshly checked. */
    public View view(UUID targetId) {
        var target = targets.get(targetId);
        var stored = read(targetId);
        if (stored == null) return new View(0, State.NOT_CONFIGURED, "Loadpilot cannot change this service.",
                target.namespace(), target.deployment(), target.container(), null, null, null);
        var state = state(target, stored);
        return view(stored, state, switch (state) {
            case STALE -> "The service or its cluster connection changed. Verify a new token.";
            case EXPIRED -> "The token expired. Verify a new token.";
            default -> "Limited to one Deployment.";
        });
    }

    /** Asks the cluster again whether the saved token still has exactly the approved access. */
    public View check(UUID targetId) {
        var saved = view(targetId);
        if (saved.state() != State.READY) return saved;
        var stored = read(targetId);
        try {
            var identity = verifier.verify(stored.url(), stored.ca(), open(targetId, stored), stored.namespace(), stored.deployment());
            if (!identity.uid().equals(stored.accountUid()))
                return view(stored, State.IDENTITY_REFUSED, "The account was replaced. Verify a new token.");
            return view(stored, State.READY, "Loadpilot can change only this Deployment.");
        } catch (ChangeAccessVerifier.Failure failure) {
            return view(stored, failure.state(), failure.getMessage());
        } catch (ConnectionProblem failure) {
            return view(stored, State.UNAVAILABLE, failure.getMessage());
        }
    }

    public View save(UUID targetId, ChangeAccessApi.Input input, String actor) {
        if (!cipher.available()) throw ConnectionProblem.unavailable();
        var target = targets.get(targetId);
        var connection = connections.inspectionKubernetesMaterial(targetId);
        if (connection == null || connection.url() == null || connection.url().isBlank())
            throw new ConnectionProblem(409, "CONNECTION_REQUIRED", "Connect this service to its cluster first.");
        String url = connections.validateWorkerEndpoint(connection.url(), connection.ca());
        ChangeAccessVerifier.Identity identity;
        try {
            identity = verifier.verify(url, connection.ca(), input.token(), target.namespace(), target.deployment());
        } catch (ChangeAccessVerifier.Failure failure) {
            throw new ConnectionProblem(failure.state() == State.BUSY ? 429 : 422, "CHANGE_ACCESS_" + failure.state().name(), failure.getMessage());
        }
        var others = connections.view(targetId);
        if (identity.uid().equals(others.inspectionAccountUid())
                || (others.worker() != null && identity.uid().equals(others.worker().accountUid())))
            throw new ConnectionProblem(422, "CHANGE_ACCESS_IDENTITY_REFUSED",
                    "This account already reads the service or runs load tests. Use a separate account for changes.");
        var expires = JwtExpiry.extractExpiry(input.token());
        String sealed = cipher.seal(input.token(), context(targetId));
        tx.executeWithoutResult(status -> {
            var current = lock(targetId);
            if (current.archivedAt() != null || current.revision() != input.targetRevision()) throw ConnectionProblem.conflict();
            var previous = read(targetId);
            if ((previous == null ? 0 : previous.version()) != input.version()) throw ConnectionProblem.conflict();
            // During recovery only a fresh token for the same account may replace the one that can restore the service.
            boolean sameAccess = previous != null && previous.accountUid().equals(identity.uid())
                    && previous.covers(target.namespace(), target.deployment(), target.container());
            if (!sameAccess && inUse(targetId)) throw inUseProblem();
            db.update("""
                    INSERT INTO workload_change_access(target_id, version, namespace, deployment, container, kubernetes_url, kubernetes_ca,
                        kubernetes_token, account_name, account_uid, token_expires_at, updated_by)
                    VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT (target_id) DO UPDATE SET version = workload_change_access.version + 1, namespace = EXCLUDED.namespace,
                        deployment = EXCLUDED.deployment, container = EXCLUDED.container, kubernetes_url = EXCLUDED.kubernetes_url,
                        kubernetes_ca = EXCLUDED.kubernetes_ca, kubernetes_token = EXCLUDED.kubernetes_token,
                        account_name = EXCLUDED.account_name, account_uid = EXCLUDED.account_uid,
                        token_expires_at = EXCLUDED.token_expires_at, updated_by = EXCLUDED.updated_by, updated_at = CURRENT_TIMESTAMP
                    """, targetId, target.namespace(), target.deployment(), target.container(), url, connection.ca(), sealed,
                    identity.name(), identity.uid(), expires == null ? null : OffsetDateTime.ofInstant(expires, ZoneOffset.UTC), actor);
            audit.record(actor, sameAccess ? "CHANGE_ACCESS_RENEWED" : "CHANGE_ACCESS_SAVED", targetId);
        });
        return view(targetId);
    }

    public View remove(UUID targetId, String actor) {
        tx.executeWithoutResult(status -> {
            lock(targetId);
            if (inUse(targetId)) throw inUseProblem();
            if (db.update("DELETE FROM workload_change_access WHERE target_id = ?", targetId) == 1)
                audit.record(actor, "CHANGE_ACCESS_REMOVED", targetId);
        });
        return view(targetId);
    }

    public boolean usableFor(UUID targetId, String namespace, String deployment, String container) {
        var stored = read(targetId);
        return stored != null && stored.covers(namespace, deployment, container)
                && state(targets.get(targetId), stored) == State.READY && cipher.available();
    }

    /** Opens a client for the saved scope. Also used to restore, so a changed read-only connection does not block it. */
    public ApiClient openClient(UUID targetId, String namespace, String deployment, String container) {
        var stored = read(targetId);
        if (stored == null) throw new ConnectionProblem(403, "CHANGE_ACCESS_REQUIRED", "Loadpilot has no permission to change this service.");
        if (!stored.covers(namespace, deployment, container))
            throw new ConnectionProblem(403, "CHANGE_ACCESS_SCOPE", "The saved permission is for a different Deployment.");
        try {
            return DeploymentChangeHttp.open(policy, stored.url(), stored.ca(), open(targetId, stored), namespace, deployment);
        } catch (IOException failure) {
            throw new ConnectionProblem(503, "CHANGE_ACCESS_UNREACHABLE", "The cluster address could not be resolved.");
        }
    }

    private State state(Target target, Stored stored) {
        if (stored.expiresAt() != null && !stored.expiresAt().isAfter(Instant.now())) return State.EXPIRED;
        var connection = connections.view(target.id());
        boolean sameCluster = stored.url().equals(ConnectionStore.origin(connection.kubernetesUrl())) && stored.ca().equals(connection.kubernetesCa());
        return sameCluster && stored.covers(target.namespace(), target.deployment(), target.container()) ? State.READY : State.STALE;
    }

    private static View view(Stored stored, State state, String message) {
        return new View(stored.version(), state, message, stored.namespace(), stored.deployment(), stored.container(),
                stored.accountName(), stored.expiresAt(), stored.updatedAt());
    }

    private Stored read(UUID targetId) {
        var rows = db.query("SELECT * FROM workload_change_access WHERE target_id = ?", (row, i) -> {
            var expires = row.getObject("token_expires_at", OffsetDateTime.class);
            return new Stored(row.getLong("version"), row.getString("namespace"), row.getString("deployment"), row.getString("container"),
                    row.getString("kubernetes_url"), row.getString("kubernetes_ca"), row.getString("kubernetes_token"),
                    row.getString("account_name"), row.getString("account_uid"), expires == null ? null : expires.toInstant(),
                    row.getObject("updated_at", OffsetDateTime.class).toInstant());
        }, targetId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    private Target lock(UUID targetId) {
        db.queryForList("SELECT id FROM registered_target WHERE id = ? FOR UPDATE", UUID.class, targetId);
        return targets.get(targetId);
    }

    private boolean inUse(UUID targetId) {
        return Boolean.TRUE.equals(db.queryForObject(
                "SELECT EXISTS (SELECT 1 FROM workload_mutation_session WHERE target_id = ? AND restoration_state <> 'RESTORED')",
                Boolean.class, targetId));
    }

    private static ConnectionProblem inUseProblem() {
        return new ConnectionProblem(409, "CHANGE_ACCESS_IN_USE",
                "This permission is needed to restore the service. Until then, only a new token for the same account is accepted.");
    }

    private String open(UUID targetId, Stored stored) { return cipher.open(stored.sealedToken(), context(targetId)); }
    private static String context(UUID targetId) { return targetId + ":change"; }
}
