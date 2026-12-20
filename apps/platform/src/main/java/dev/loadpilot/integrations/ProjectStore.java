package dev.loadpilot.integrations;

import dev.loadpilot.experiments.RunIntents;
import jakarta.validation.constraints.AssertTrue;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.net.URI;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.Locale;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;

@Service
public class ProjectStore {
    private static final String DNS_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
    private static final String PROJECT_VIEW_SELECT = """
            SELECT p.namespace, p.name, p.default_base_url, p.production_locked, p.revision, p.updated_at,
                   c.revision AS conn_revision, c.kubernetes_url AS conn_kube_url, c.kubernetes_ca AS conn_kube_ca,
                   c.kubernetes_token AS conn_kube_token, c.prometheus_url AS conn_prom_url,
                   c.prometheus_ca AS conn_prom_ca, c.prometheus_token AS conn_prom_token,
                   w.revision AS worker_revision, w.version AS worker_version, w.kubernetes_url AS worker_url,
                   w.kubernetes_ca AS worker_ca, w.runner_namespace AS worker_ns,
                   w.account_name AS worker_account_name, w.account_uid AS worker_account_uid
            FROM project p
            LEFT JOIN project_connection c ON c.namespace = p.namespace
            LEFT JOIN project_worker_connection w ON w.namespace = p.namespace
            """;

    private final JdbcTemplate database;
    private final SecretCipher cipher;
    private final EndpointPolicy policy;
    private final TransactionTemplate transactions;
    private final RunIntents runs;

    public ProjectStore(JdbcTemplate database, SecretCipher cipher, EndpointPolicy policy) {
        this(database, cipher, policy, null, null);
    }

    public ProjectStore(JdbcTemplate database, SecretCipher cipher, EndpointPolicy policy, TransactionTemplate transactions) {
        this(database, cipher, policy, transactions, null);
    }

    @Autowired
    public ProjectStore(JdbcTemplate database, SecretCipher cipher, EndpointPolicy policy,
                        TransactionTemplate transactions, RunIntents runs) {
        this.database = database;
        this.cipher = cipher;
        this.policy = policy;
        this.transactions = transactions;
        this.runs = runs;
    }

    public record UpsertInput(
            @Size(max = 100) String name,
            @Size(max = 2048) String defaultBaseUrl,
            boolean productionLocked) {}

    public record ProjectConnectionInput(
            @Min(0) long revision,
            @NotBlank @Size(max = 2048) String kubernetesUrl,
            @NotNull @Size(max = 16384) String kubernetesCa,
            @NotNull @Size(max = 8192) @Pattern(regexp = "[A-Za-z0-9._~+/=\\-]*") String kubernetesToken,
            @NotNull @Size(max = 2048) String prometheusUrl,
            @NotNull @Size(max = 16384) String prometheusCa,
            @NotNull @Size(max = 8192) @Pattern(regexp = "[A-Za-z0-9._~+/=\\-]*") String prometheusToken,
            @AssertTrue boolean readOnlyAcknowledged) {
        @Override public String toString() { return "ProjectConnectionInput[credentials=redacted]"; }
    }

    public record ProjectWorkerInput(
            @Min(0) long version,
            @NotBlank @Size(max = 2048) String url,
            @NotNull @Size(max = 16384) String ca,
            @NotBlank @Size(max = 63) @Pattern(regexp = DNS_LABEL) String namespace,
            @NotBlank @Size(max = 8192) @Pattern(regexp = "[A-Za-z0-9._~+/=\\-]+") String token,
            @AssertTrue boolean scopeAcknowledged) {
        @Override public String toString() { return "ProjectWorkerInput[credentials=redacted]"; }
    }

    public record ProjectView(
            String namespace,
            String name,
            String defaultBaseUrl,
            boolean productionLocked,
            long revision,
            Instant updatedAt,
            boolean hasClusterConnection,
            long connectionRevision,
            String kubernetesUrl,
            String kubernetesCa,
            String prometheusUrl,
            String prometheusCa,
            boolean hasPrometheusToken,
            ConnectionStore.WorkerView worker) {}

    private record StoredConnection(
            long revision, String kubeUrl, String kubeCa, String kubeToken,
            String promUrl, String promCa, String promToken, Instant updatedAt) {}

    private record StoredWorker(ConnectionStore.WorkerView view, String token) {}

    record RenewableProjectWorker(String namespace, long revision, long version, String url, String ca,
                                  String runnerNamespace, String accountName, String accountUid, String token) {
        @Override public String toString() {
            return "RenewableProjectWorker[namespace=" + namespace + ",credentials=redacted]";
        }
    }

    List<RenewableProjectWorker> listRenewableWorkers() {
        if (!cipher.available()) return List.of();
        return database.query("""
                SELECT namespace, revision, version, kubernetes_url, kubernetes_ca, kubernetes_token,
                       runner_namespace, account_name, account_uid
                FROM project_worker_connection
                WHERE account_name IS NOT NULL
                  AND account_uid IS NOT NULL
                  AND runner_namespace IS NOT NULL
                ORDER BY namespace ASC
                """, (row, index) -> {
            String ns = row.getString("namespace");
            String token = openToken(row.getString("kubernetes_token"), "project:" + ns + ":execution");
            return new RenewableProjectWorker(
                    ns, row.getLong("revision"), row.getLong("version"),
                    row.getString("kubernetes_url"), row.getString("kubernetes_ca"),
                    row.getString("runner_namespace"), row.getString("account_name"),
                    row.getString("account_uid"), token);
        });
    }

    RenewableProjectWorker findRenewableWorker(String rawNamespace) {
        String ns = normalizeNamespace(rawNamespace);
        StoredWorker stored = readWorker(ns);
        if (stored == null) return null;
        var worker = stored.view();
        if (worker.accountName() == null || worker.accountUid() == null || worker.namespace() == null) return null;
        String token = cipher.available() ? openToken(stored.token(), "project:" + ns + ":execution") : null;
        return new RenewableProjectWorker(ns, worker.revision(), worker.version(), worker.url(), worker.ca(),
                worker.namespace(), worker.accountName(), worker.accountUid(), token);
    }

    @Transactional
    boolean applyRenewedToken(String rawNamespace, long expectedVersion, long expectedRevision, String url, String ca,
                              String runnerNamespace, String accountName, String accountUid,
                              String newToken, String actor, String auditAction) {
        String ns = normalizeNamespace(rawNamespace);
        if (!cipher.available()) throw ConnectionProblem.unavailable();
        String sealed = cipher.seal(newToken, "project:" + ns + ":execution");
        int updated = database.update("""
                UPDATE project_worker_connection
                SET version = version + 1, kubernetes_token = ?, updated_at = CURRENT_TIMESTAMP
                WHERE namespace = ? AND version = ? AND revision = ?
                  AND kubernetes_url = ? AND kubernetes_ca = ? AND runner_namespace = ?
                  AND account_name = ? AND account_uid = ?
                """, sealed, ns, expectedVersion, expectedRevision, url, ca, runnerNamespace, accountName, accountUid);
        if (updated != 1) return false;
        recordAudit(actor, auditAction);
        return true;
    }

    public List<ProjectView> list() {
        return database.query(
                PROJECT_VIEW_SELECT + " ORDER BY p.name ASC, p.namespace ASC",
                ProjectStore::mapProjectView);
    }

    public ProjectView get(String rawNamespace) {
        String ns = normalizeNamespace(rawNamespace);
        return database.query(
                PROJECT_VIEW_SELECT + " WHERE p.namespace = ?",
                ProjectStore::mapProjectView,
                ns).stream().findFirst()
                .orElseThrow(() -> new ConnectionProblem(404, "PROJECT_NOT_FOUND", "Project not found."));
    }

    @Transactional
    public ProjectView upsert(String rawNamespace, UpsertInput input, String actor) {
        String ns = normalizeNamespace(rawNamespace);
        String name = input.name() == null || input.name().isBlank() ? ns : input.name().trim();
        String defaultUrl = input.defaultBaseUrl() == null ? "" : input.defaultBaseUrl().trim();
        validateDefaultBaseUrl(defaultUrl);

        database.update("""
                INSERT INTO project(namespace, name, default_base_url, production_locked)
                VALUES (?, ?, ?, ?)
                ON CONFLICT (namespace) DO UPDATE
                SET name = EXCLUDED.name,
                    default_base_url = EXCLUDED.default_base_url,
                    production_locked = EXCLUDED.production_locked,
                    revision = project.revision + 1,
                    updated_at = CURRENT_TIMESTAMP
                """, ns, name, defaultUrl, input.productionLocked());
        recordAudit(actor, "PROJECT_SAVED");
        return get(ns);
    }

    @Transactional
    public void delete(String rawNamespace, String actor) {
        String ns = normalizeNamespace(rawNamespace);
        database.queryForList("SELECT namespace FROM project WHERE namespace = ? FOR UPDATE", String.class, ns);
        Integer activeTargets = database.queryForObject(
                "SELECT count(*) FROM registered_target WHERE namespace = ? AND archived_at IS NULL",
                Integer.class, ns);
        if (activeTargets != null && activeTargets > 0) {
            throw new ConnectionProblem(409, "PROJECT_NOT_EMPTY",
                    "Archive or move active services in this project before removing it.");
        }
        if (runs != null && runs.hasActiveOrUnresolvedRunInNamespace(ns)) {
            throw new ConnectionProblem(409, "CONNECTION_IN_USE",
                    "Wait for active or unresolved runs in this project to finish before removing it.");
        }
        int deleted = database.update("DELETE FROM project WHERE namespace = ?", ns);
        if (deleted > 0) recordAudit(actor, "PROJECT_DELETED");
    }

    @Transactional
    public ProjectView saveConnection(String rawNamespace, ProjectConnectionInput input, String actor) {
        String ns = normalizeNamespace(rawNamespace);
        if (!cipher.available()) throw ConnectionProblem.unavailable();
        validateClusterEndpoint(input.kubernetesUrl(), input.kubernetesCa());
        if (!input.prometheusUrl().isBlank()) policy.validate(input.prometheusUrl(), true);
        ConnectionStore.validateCertificate(input.prometheusCa());

        ensureProjectExists(ns);
        database.queryForList("SELECT namespace FROM project WHERE namespace = ? FOR UPDATE", String.class, ns);
        StoredConnection previous = readConnection(ns);
        if ((previous == null ? 0 : previous.revision()) != input.revision()) throw ConnectionProblem.conflict();
        if (previous != null && ((!origin(previous.kubeUrl()).equals(origin(input.kubernetesUrl())) && input.kubernetesToken().isEmpty())
                || (!input.prometheusUrl().isBlank() && !previous.promToken().isEmpty()
                && !origin(previous.promUrl()).equals(origin(input.prometheusUrl())) && input.prometheusToken().isEmpty()))) {
            throw new ConnectionProblem(400, "REPLACEMENT_TOKEN_REQUIRED",
                    "Enter a replacement token when changing an authenticated endpoint.");
        }
        String kubeToken = input.kubernetesToken().isEmpty()
                ? (previous == null ? "" : previous.kubeToken())
                : cipher.seal(input.kubernetesToken(), "project:" + ns + ":kube");
        if (kubeToken.isEmpty()) throw ConnectionProblem.invalid();
        String promToken = input.prometheusUrl().isBlank() ? "" : input.prometheusToken().isEmpty()
                ? (previous == null ? "" : previous.promToken())
                : cipher.seal(input.prometheusToken(), "project:" + ns + ":prom");

        if (previous == null) {
            try {
                database.update("""
                        INSERT INTO project_connection(namespace, kubernetes_url, kubernetes_ca, kubernetes_token,
                            prometheus_url, prometheus_ca, prometheus_token)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                        """, ns, input.kubernetesUrl().trim(), input.kubernetesCa().trim(), kubeToken,
                        input.prometheusUrl().trim(), input.prometheusCa().trim(), promToken);
            } catch (DuplicateKeyException conflict) {
                throw ConnectionProblem.conflict();
            }
        } else if (database.update("""
                UPDATE project_connection
                SET revision = revision + 1, kubernetes_url = ?, kubernetes_ca = ?, kubernetes_token = ?,
                    prometheus_url = ?, prometheus_ca = ?, prometheus_token = ?, updated_at = CURRENT_TIMESTAMP
                WHERE namespace = ? AND revision = ?
                """, input.kubernetesUrl().trim(), input.kubernetesCa().trim(), kubeToken,
                input.prometheusUrl().trim(), input.prometheusCa().trim(), promToken, ns, input.revision()) != 1) {
            throw ConnectionProblem.conflict();
        }
        recordAudit(actor, "PROJECT_CONNECTION_SAVED");
        return get(ns);
    }

    /** Verifies external worker credentials outside database transactions, then persists atomically. */
    public ProjectView saveWorker(String rawNamespace, ProjectWorkerInput input, WorkerCredentialVerifier verifier, String actor) {
        String ns = normalizeNamespace(rawNamespace);
        if (!cipher.available()) throw ConnectionProblem.unavailable();
        String endpoint = validateClusterEndpoint(input.url(), input.ca());
        StoredWorker precheck = readWorker(ns);
        if ((precheck == null ? 0 : precheck.view().version()) != input.version()) {
            throw ConnectionProblem.conflict();
        }
        WorkerCredentialVerifier.Identity identity;
        try {
            identity = verifier.verify(endpoint, input.ca().trim(), input.token().trim(), input.namespace().trim(), null);
        } catch (WorkerCredentialVerifier.Failure failure) {
            throw new ConnectionProblem(failure.state() == WorkerCredentialVerifier.State.BUSY ? 429 : 422,
                    "WORKER_" + failure.state().name(), failure.getMessage());
        }

        if (transactions != null) {
            return transactions.execute(status -> persistWorker(ns, endpoint, input, identity, actor));
        }
        return persistWorker(ns, endpoint, input, identity, actor);
    }

    private ProjectView persistWorker(String ns, String endpoint, ProjectWorkerInput input,
                                      WorkerCredentialVerifier.Identity identity, String actor) {
        ensureProjectExists(ns);
        database.queryForList("SELECT namespace FROM project WHERE namespace = ? FOR UPDATE", String.class, ns);
        StoredWorker existing = readWorker(ns);
        ConnectionStore.WorkerView previous = existing == null ? null : existing.view();
        if ((previous == null ? 0 : previous.version()) != input.version()) throw ConnectionProblem.conflict();
        String ca = input.ca().trim();
        String runnerNamespace = input.namespace().trim();
        boolean renewal = previous != null
                && previous.url().equals(endpoint)
                && previous.ca().equals(ca)
                && runnerNamespace.equals(previous.namespace())
                && previous.accountUid() != null
                && previous.accountName().equals(identity.name())
                && previous.accountUid().equals(identity.uid());
        if (!renewal && runs != null && runs.hasActiveOrUnresolvedRunInNamespace(ns)) {
            throw new ConnectionProblem(409, "CONNECTION_IN_USE",
                    "During a run or unresolved cleanup, renew the same verified worker account and keep its endpoint and CA.");
        }
        String sealedToken = cipher.seal(input.token().trim(), "project:" + ns + ":execution");

        if (previous == null) {
            try {
                database.update("""
                        INSERT INTO project_worker_connection(namespace, revision, version, kubernetes_url, kubernetes_ca,
                            kubernetes_token, account_name, account_uid, runner_namespace)
                        VALUES (?, 1, 1, ?, ?, ?, ?, ?, ?)
                        """, ns, endpoint, ca, sealedToken, identity.name(), identity.uid(), runnerNamespace);
            } catch (DuplicateKeyException conflict) {
                throw ConnectionProblem.conflict();
            }
        } else if (database.update("""
                UPDATE project_worker_connection
                SET revision = ?, version = version + 1, kubernetes_url = ?, kubernetes_ca = ?,
                    kubernetes_token = ?, account_name = ?, account_uid = ?, runner_namespace = ?, updated_at = CURRENT_TIMESTAMP
                WHERE namespace = ? AND version = ?
                """, renewal ? previous.revision() : previous.revision() + 1, endpoint, ca, sealedToken,
                identity.name(), identity.uid(), runnerNamespace, ns, input.version()) != 1) {
            throw ConnectionProblem.conflict();
        }
        recordAudit(actor, renewal ? "PROJECT_WORKER_RENEWED" : "PROJECT_WORKER_SAVED");
        return get(ns);
    }

    // ── Package-private readers for transparent inheritance in ConnectionStore & SystemInspector ──

    ConnectionStore.View readConnectionViewForNamespace(String namespace) {
        String ns = safeNamespace(namespace);
        if (ns == null) return null;
        return database.query("""
                SELECT c.revision AS conn_revision, c.kubernetes_url AS conn_kube_url, c.kubernetes_ca AS conn_kube_ca,
                       c.kubernetes_token AS conn_kube_token, c.prometheus_url AS conn_prom_url,
                       c.prometheus_ca AS conn_prom_ca, c.prometheus_token AS conn_prom_token, c.updated_at AS conn_updated_at,
                       w.revision AS worker_revision, w.version AS worker_version, w.kubernetes_url AS worker_url,
                       w.kubernetes_ca AS worker_ca, w.runner_namespace AS worker_ns,
                       w.account_name AS worker_account_name, w.account_uid AS worker_account_uid
                FROM project p
                LEFT JOIN project_connection c ON c.namespace = p.namespace
                LEFT JOIN project_worker_connection w ON w.namespace = p.namespace
                WHERE p.namespace = ?
                """, (row, index) -> {
            long connRevision = row.getLong("conn_revision");
            boolean hasConnRow = !row.wasNull();
            long workerRevision = row.getLong("worker_revision");
            boolean hasWorkerRow = !row.wasNull();
            if (!hasConnRow && !hasWorkerRow) return null;
            ConnectionStore.WorkerView workerView = hasWorkerRow
                    ? new ConnectionStore.WorkerView(
                            workerRevision,
                            row.getLong("worker_version"),
                            row.getString("worker_url"),
                            row.getString("worker_ca"),
                            row.getString("worker_ns"),
                            row.getString("worker_account_name"),
                            row.getString("worker_account_uid"),
                            false,
                            true)
                    : null;
            if (!hasConnRow) {
                return new ConnectionStore.View(0, "", "", false, "", "", false, null, workerView, false);
            }
            String kubeToken = row.getString("conn_kube_token");
            String promToken = row.getString("conn_prom_token");
            OffsetDateTime updated = row.getObject("conn_updated_at", OffsetDateTime.class);
            return new ConnectionStore.View(
                    connRevision,
                    row.getString("conn_kube_url"),
                    row.getString("conn_kube_ca"),
                    kubeToken != null && !kubeToken.isEmpty(),
                    row.getString("conn_prom_url"),
                    row.getString("conn_prom_ca"),
                    promToken != null && !promToken.isEmpty(),
                    updated == null ? null : updated.toInstant(),
                    workerView,
                    true);
        }, ns).stream().filter(v -> v != null).findFirst().orElse(null);
    }

    ConnectionStore.Material readMaterialForNamespace(String namespace) {
        String ns = safeNamespace(namespace);
        if (ns == null) return null;
        StoredConnection conn = readConnection(ns);
        if (conn == null) return null;
        String kube = openToken(conn.kubeToken(), "project:" + ns + ":kube");
        String prom = openToken(conn.promToken(), "project:" + ns + ":prom");
        return new ConnectionStore.Material(
                conn.revision(), conn.kubeUrl(), conn.kubeCa(), kube,
                conn.promUrl(), conn.promCa(), prom, kube == null, prom == null);
    }

    ConnectionStore.KubernetesMaterial readInspectionKubeForNamespace(String namespace) {
        String ns = safeNamespace(namespace);
        if (ns == null) return null;
        StoredConnection conn = readConnection(ns);
        if (conn == null || conn.kubeToken().isEmpty()) return null;
        return new ConnectionStore.KubernetesMaterial(
                conn.revision(), conn.kubeUrl(), conn.kubeCa(),
                cipher.open(conn.kubeToken(), "project:" + ns + ":kube"));
    }

    ConnectionStore.KubernetesMaterial readWorkerKubeForNamespace(String namespace) {
        String ns = safeNamespace(namespace);
        if (ns == null) return null;
        StoredWorker worker = readWorker(ns);
        if (worker == null) return null;
        return new ConnectionStore.KubernetesMaterial(
                worker.view().revision(), worker.view().url(), worker.view().ca(),
                cipher.open(worker.token(), "project:" + ns + ":execution"));
    }

    Instant readWorkerTokenExpiryForNamespace(String namespace) {
        String ns = safeNamespace(namespace);
        if (ns == null || !cipher.available()) return null;
        StoredWorker worker = readWorker(ns);
        if (worker == null || worker.token() == null || worker.token().isEmpty()) return null;
        return JwtExpiry.extractExpiry(openToken(worker.token(), "project:" + ns + ":execution"));
    }

    // ── Helpers ──

    private void ensureProjectExists(String ns) {
        database.update("""
                INSERT INTO project(namespace, name) VALUES (?, ?)
                ON CONFLICT (namespace) DO NOTHING
                """, ns, ns);
    }

    private StoredConnection readConnection(String ns) {
        return database.query(
                "SELECT revision, kubernetes_url, kubernetes_ca, kubernetes_token, prometheus_url, prometheus_ca, prometheus_token, updated_at FROM project_connection WHERE namespace = ?",
                (row, i) -> new StoredConnection(
                        row.getLong("revision"),
                        row.getString("kubernetes_url"),
                        row.getString("kubernetes_ca"),
                        row.getString("kubernetes_token"),
                        row.getString("prometheus_url"),
                        row.getString("prometheus_ca"),
                        row.getString("prometheus_token"),
                        row.getObject("updated_at", OffsetDateTime.class).toInstant()),
                ns).stream().findFirst().orElse(null);
    }

    private StoredWorker readWorker(String ns) {
        return database.query(
                "SELECT revision, version, kubernetes_url, kubernetes_ca, kubernetes_token, account_name, account_uid, runner_namespace FROM project_worker_connection WHERE namespace = ?",
                (row, i) -> new StoredWorker(
                        new ConnectionStore.WorkerView(
                                row.getLong("revision"),
                                row.getLong("version"),
                                row.getString("kubernetes_url"),
                                row.getString("kubernetes_ca"),
                                row.getString("runner_namespace"),
                                row.getString("account_name"),
                                row.getString("account_uid"),
                                false),
                        row.getString("kubernetes_token")),
                ns).stream().findFirst().orElse(null);
    }

    private static ProjectView mapProjectView(ResultSet row, int index) throws SQLException {
        long connRevision = row.getLong("conn_revision");
        boolean hasConnRow = !row.wasNull();
        String connKubeToken = row.getString("conn_kube_token");
        String connPromToken = row.getString("conn_prom_token");

        long workerRevision = row.getLong("worker_revision");
        boolean hasWorkerRow = !row.wasNull();
        ConnectionStore.WorkerView worker = hasWorkerRow
                ? new ConnectionStore.WorkerView(
                        workerRevision,
                        row.getLong("worker_version"),
                        row.getString("worker_url"),
                        row.getString("worker_ca"),
                        row.getString("worker_ns"),
                        row.getString("worker_account_name"),
                        row.getString("worker_account_uid"),
                        false)
                : null;

        return new ProjectView(
                row.getString("namespace"),
                row.getString("name"),
                row.getString("default_base_url"),
                row.getBoolean("production_locked"),
                row.getLong("revision"),
                row.getObject("updated_at", OffsetDateTime.class).toInstant(),
                hasConnRow && connKubeToken != null && !connKubeToken.isEmpty(),
                hasConnRow ? connRevision : 0,
                hasConnRow && row.getString("conn_kube_url") != null ? row.getString("conn_kube_url") : "",
                hasConnRow && row.getString("conn_kube_ca") != null ? row.getString("conn_kube_ca") : "",
                hasConnRow && row.getString("conn_prom_url") != null ? row.getString("conn_prom_url") : "",
                hasConnRow && row.getString("conn_prom_ca") != null ? row.getString("conn_prom_ca") : "",
                hasConnRow && connPromToken != null && !connPromToken.isEmpty(),
                worker);
    }

    private void recordAudit(String actor, String action) {
        if (actor == null || actor.isBlank()) return;
        database.update("INSERT INTO access_audit(actor, action, object_type, outcome) VALUES (?, ?, 'PROJECT', 'SUCCESS')",
                actor, action);
    }

    private String openToken(String sealed, String scope) {
        try { return sealed.isEmpty() ? "" : cipher.open(sealed, scope); }
        catch (ConnectionProblem unavailable) { return null; }
    }

    private String validateClusterEndpoint(String url, String ca) {
        return ConnectionStore.validateClusterEndpoint(policy, url, ca);
    }

    private void validateDefaultBaseUrl(String value) {
        if (value.isEmpty()) return;
        try {
            URI uri = URI.create(value);
            if (!("http".equals(uri.getScheme()) || "https".equals(uri.getScheme()))
                    || uri.getHost() == null || uri.getUserInfo() != null
                    || uri.getRawQuery() != null || uri.getRawFragment() != null
                    || uri.getPort() == 0 || uri.getPort() > 65535) {
                throw ConnectionProblem.invalid();
            }
        } catch (IllegalArgumentException invalid) {
            throw ConnectionProblem.invalid();
        }
    }

    static String normalizeNamespace(String raw) {
        if (raw == null) throw ConnectionProblem.invalid();
        String ns = raw.trim().toLowerCase(Locale.ROOT);
        if (ns.isEmpty() || ns.length() > 63 || !ns.matches(DNS_LABEL)) throw ConnectionProblem.invalid();
        return ns;
    }

    private static String safeNamespace(String raw) {
        if (raw == null) return null;
        String ns = raw.trim().toLowerCase(Locale.ROOT);
        return ns.isEmpty() || ns.length() > 63 || !ns.matches(DNS_LABEL) ? null : ns;
    }

    private static String origin(String value) {
        return ConnectionStore.origin(value);
    }
}
