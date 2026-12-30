package dev.loadpilot.integrations;

import com.fasterxml.jackson.annotation.JsonInclude;
import dev.loadpilot.audit.AuditLog;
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
import java.time.ZoneOffset;
import java.time.format.DateTimeParseException;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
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
                   c.revision AS conn_revision, c.version AS conn_version,
                   c.prometheus_version AS conn_prom_version, c.prometheus_auth_mode AS conn_prom_auth_mode,
                   c.kubernetes_url AS conn_kube_url, c.kubernetes_ca AS conn_kube_ca,
                   c.kubernetes_token AS conn_kube_token, c.prometheus_url AS conn_prom_url,
                   c.prometheus_ca AS conn_prom_ca, c.prometheus_token AS conn_prom_token,
                   c.account_name AS conn_account_name, c.account_uid AS conn_account_uid,
                   c.auto_renewable AS conn_auto_renewable, c.token_expires_at AS conn_token_expires_at,
                   c.renewal_status AS conn_renewal_status, c.renewal_message AS conn_renewal_message,
                   c.last_renewed_at AS conn_last_renewed_at,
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
            @AssertTrue boolean readOnlyAcknowledged,
            @Pattern(regexp = "^(?:|INDEPENDENT|SHARED_KUBERNETES)$") String prometheusAuthMode,
            Boolean verifyAndEnroll,
            @Size(max = 253) String expectedServiceAccount,
            @Size(max = 128) String expectedServiceAccountUid,
            @Size(max = 64) String tokenExpiresAt) {
        public ProjectConnectionInput(
                long revision, String kubernetesUrl, String kubernetesCa, String kubernetesToken,
                String prometheusUrl, String prometheusCa, String prometheusToken, boolean readOnlyAcknowledged) {
            this(revision, kubernetesUrl, kubernetesCa, kubernetesToken, prometheusUrl, prometheusCa, prometheusToken,
                    readOnlyAcknowledged, "INDEPENDENT", Boolean.FALSE, null, null, null);
        }
        public ProjectConnectionInput(
                long revision, String kubernetesUrl, String kubernetesCa, String kubernetesToken,
                String prometheusUrl, String prometheusCa, String prometheusToken, boolean readOnlyAcknowledged,
                String prometheusAuthMode, Boolean verifyAndEnroll) {
            this(revision, kubernetesUrl, kubernetesCa, kubernetesToken, prometheusUrl, prometheusCa, prometheusToken,
                    readOnlyAcknowledged, prometheusAuthMode, verifyAndEnroll, null, null, null);
        }
        public String normalizedPrometheusAuthMode() {
            return "SHARED_KUBERNETES".equals(prometheusAuthMode) ? "SHARED_KUBERNETES" : "INDEPENDENT";
        }
        public boolean hasExpectedIdentity() {
            return (expectedServiceAccount != null && !expectedServiceAccount.isBlank())
                    || (expectedServiceAccountUid != null && !expectedServiceAccountUid.isBlank());
        }
        public boolean shouldVerifyAndEnroll() {
            return Boolean.TRUE.equals(verifyAndEnroll) || hasExpectedIdentity();
        }
        public Instant parsedTokenExpiresAt() {
            if (tokenExpiresAt == null || tokenExpiresAt.isBlank()) return null;
            try {
                return Instant.parse(tokenExpiresAt.trim());
            } catch (DateTimeParseException invalid) {
                throw ConnectionProblem.invalid();
            }
        }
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
            ConnectionStore.WorkerView worker,
            long connectionVersion,
            long prometheusVersion,
            String prometheusAuthMode,
            @JsonInclude(JsonInclude.Include.NON_NULL) String inspectionAccountName,
            @JsonInclude(JsonInclude.Include.NON_NULL) String inspectionAccountUid,
            boolean inspectionAutoRenewable,
            @JsonInclude(JsonInclude.Include.NON_NULL) Instant kubernetesTokenExpiresAt,
            @JsonInclude(JsonInclude.Include.NON_NULL) Boolean kubernetesTokenExpiringSoon,
            @JsonInclude(JsonInclude.Include.NON_NULL) Instant prometheusTokenExpiresAt,
            @JsonInclude(JsonInclude.Include.NON_NULL) Boolean prometheusTokenExpiringSoon,
            String inspectionRenewalStatus,
            @JsonInclude(JsonInclude.Include.NON_NULL) String inspectionRenewalMessage,
            @JsonInclude(JsonInclude.Include.NON_NULL) Instant inspectionLastRenewedAt) {
        public ProjectView(
                String namespace, String name, String defaultBaseUrl, boolean productionLocked, long revision,
                Instant updatedAt, boolean hasClusterConnection, long connectionRevision, String kubernetesUrl,
                String kubernetesCa, String prometheusUrl, String prometheusCa, boolean hasPrometheusToken,
                ConnectionStore.WorkerView worker) {
            this(namespace, name, defaultBaseUrl, productionLocked, revision, updatedAt, hasClusterConnection,
                    connectionRevision, kubernetesUrl, kubernetesCa, prometheusUrl, prometheusCa, hasPrometheusToken,
                    worker, hasClusterConnection ? 1 : 0, hasClusterConnection ? 1 : 0, "INDEPENDENT",
                    null, null, false, null, null, null, null, "NOT_ENROLLED", null, null);
        }
        ProjectView asRenewing() {
            return new ProjectView(
                    namespace, name, defaultBaseUrl, productionLocked, revision, updatedAt,
                    hasClusterConnection, connectionRevision, kubernetesUrl, kubernetesCa,
                    prometheusUrl, prometheusCa, hasPrometheusToken, worker,
                    connectionVersion, prometheusVersion, prometheusAuthMode,
                    inspectionAccountName, inspectionAccountUid, inspectionAutoRenewable,
                    kubernetesTokenExpiresAt, kubernetesTokenExpiringSoon,
                    prometheusTokenExpiresAt, prometheusTokenExpiringSoon,
                    "RENEWING", "Automatic inspection token renewal is in progress.", inspectionLastRenewedAt);
        }
    }

    private record StoredConnection(
            long revision, long version, long promVersion, String promAuthMode,
            String kubeUrl, String kubeCa, String kubeToken,
            String promUrl, String promCa, String promToken,
            String accountName, String accountUid, String accountNamespace,
            boolean autoRenewable, Instant tokenExpiresAt,
            String renewalStatus, String renewalMessage, Instant lastRenewedAt,
            Instant nextRetryAt, int consecutiveFailures, Instant updatedAt) {}

    private record StoredWorker(ConnectionStore.WorkerView view, String token) {}

    record RenewableProjectWorker(String namespace, long revision, long version, String url, String ca,
                                  String runnerNamespace, String accountName, String accountUid, String token) {
        @Override public String toString() {
            return "RenewableProjectWorker[namespace=" + namespace + ",credentials=redacted]";
        }
    }

    record RenewableProjectInspection(
            String namespace, long revision, long version, String url, String ca,
            String accountName, String accountUid, String accountNamespace, String token,
            Instant tokenExpiresAt, String renewalStatus, Instant nextRetryAt, int consecutiveFailures) {
        @Override public String toString() {
            return "RenewableProjectInspection[namespace=" + namespace + ",credentials=redacted]";
        }
    }

    record InspectionVerifyMaterial(
            String namespace, long revision, long version, String url, String ca, String token) {
        @Override public String toString() {
            return "InspectionVerifyMaterial[namespace=" + namespace + ",credentials=redacted]";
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

    // ── Inspection token renewal storage methods ──

    List<RenewableProjectInspection> listRenewableInspections() {
        if (!cipher.available()) return List.of();
        return database.query("""
                SELECT namespace, revision, version, kubernetes_url, kubernetes_ca, kubernetes_token,
                       account_name, account_uid, account_namespace, token_expires_at,
                       renewal_status, next_retry_at, consecutive_failures
                FROM project_connection
                WHERE auto_renewable = TRUE
                  AND account_name IS NOT NULL
                  AND account_uid IS NOT NULL
                  AND account_namespace IS NOT NULL
                ORDER BY namespace ASC
                """, (row, index) -> {
            String ns = row.getString("namespace");
            String token = openToken(row.getString("kubernetes_token"), "project:" + ns + ":kube");
            return new RenewableProjectInspection(
                    ns, row.getLong("revision"), row.getLong("version"),
                    row.getString("kubernetes_url"), row.getString("kubernetes_ca"),
                    row.getString("account_name"), row.getString("account_uid"),
                    row.getString("account_namespace"), token,
                    toInstant(row.getObject("token_expires_at", OffsetDateTime.class)),
                    row.getString("renewal_status"),
                    toInstant(row.getObject("next_retry_at", OffsetDateTime.class)),
                    row.getInt("consecutive_failures"));
        });
    }

    RenewableProjectInspection findRenewableInspection(String rawNamespace) {
        String ns = normalizeNamespace(rawNamespace);
        StoredConnection stored = readConnection(ns);
        if (stored == null || !stored.autoRenewable() || stored.accountName() == null
                || stored.accountUid() == null || stored.accountNamespace() == null) {
            return null;
        }
        String token = cipher.available() ? openToken(stored.kubeToken(), "project:" + ns + ":kube") : null;
        return new RenewableProjectInspection(
                ns, stored.revision(), stored.version(), stored.kubeUrl(), stored.kubeCa(),
                stored.accountName(), stored.accountUid(), stored.accountNamespace(), token,
                stored.tokenExpiresAt(), stored.renewalStatus(), stored.nextRetryAt(), stored.consecutiveFailures());
    }

    InspectionVerifyMaterial readInspectionForVerify(String rawNamespace) {
        String ns = normalizeNamespace(rawNamespace);
        StoredConnection stored = readConnection(ns);
        if (stored == null || stored.kubeToken().isEmpty()) return null;
        String token = cipher.available() ? openToken(stored.kubeToken(), "project:" + ns + ":kube") : null;
        return new InspectionVerifyMaterial(ns, stored.revision(), stored.version(), stored.kubeUrl(), stored.kubeCa(), token);
    }

    @Transactional
    boolean applyRenewedInspectionToken(
            String rawNamespace, long expectedVersion, long expectedRevision, String url, String ca,
            String accountName, String accountUid, String accountNamespace,
            String newToken, Instant newExpiresAt, Instant renewedAt, String actor, String auditAction) {
        String ns = normalizeNamespace(rawNamespace);
        if (!cipher.available()) throw ConnectionProblem.unavailable();
        String sealed = cipher.seal(newToken, "project:" + ns + ":kube");
        int updated = database.update("""
                UPDATE project_connection
                SET version = version + 1,
                    kubernetes_token = ?,
                    token_expires_at = ?,
                    renewal_status = 'READY',
                    renewal_message = NULL,
                    last_renewed_at = ?,
                    last_renewal_attempt_at = ?,
                    next_retry_at = NULL,
                    consecutive_failures = 0,
                    updated_at = CURRENT_TIMESTAMP
                WHERE namespace = ?
                  AND version = ?
                  AND revision = ?
                  AND auto_renewable = TRUE
                  AND kubernetes_url = ?
                  AND kubernetes_ca = ?
                  AND account_name = ?
                  AND account_uid = ?
                  AND account_namespace = ?
                """, sealed, toOffset(newExpiresAt), toOffset(renewedAt), toOffset(renewedAt),
                ns, expectedVersion, expectedRevision, url, ca, accountName, accountUid, accountNamespace);
        if (updated != 1) return false;
        recordAudit(actor, auditAction, "SUCCESS");
        return true;
    }

    @Transactional
    boolean recordInspectionRenewalStatus(
            String rawNamespace, long expectedVersion, long expectedRevision,
            String status, String message, Instant attemptAt, Instant nextRetryAt, int consecutiveFailures,
            String actor, String auditAction, String auditOutcome) {
        String ns = normalizeNamespace(rawNamespace);
        int updated = database.update("""
                UPDATE project_connection
                SET renewal_status = ?,
                    renewal_message = ?,
                    last_renewal_attempt_at = ?,
                    next_retry_at = ?,
                    consecutive_failures = ?
                WHERE namespace = ? AND version = ? AND revision = ?
                """, status, truncate(message, 500), toOffset(attemptAt), toOffset(nextRetryAt),
                Math.max(0, consecutiveFailures), ns, expectedVersion, expectedRevision);
        if (updated != 1) return false;
        if (auditAction != null && !auditAction.isBlank()) {
            recordAudit(actor, auditAction, auditOutcome == null ? "FAILED" : auditOutcome);
        }
        return true;
    }

    @Transactional
    boolean enrollVerifiedInspection(
            String rawNamespace, long expectedRevision, long expectedVersion, String url, String ca,
            InspectionCredentialVerifier.Identity identity, Instant tokenExpiresAt, String actor) {
        String ns = normalizeNamespace(rawNamespace);
        boolean renewable = identity.selfRenewable();
        String status = renewable ? "READY" : "PERMISSION_DENIED";
        String msg = renewable ? null
                : "Inspection identity verified, but the ServiceAccount lacks RBAC to renew its own token (resources: [serviceaccounts/token], resourceNames: ["
                        + identity.serviceAccountName() + "], verbs: [create] in namespace " + identity.accountNamespace() + ").";
        int updated = database.update("""
                UPDATE project_connection
                SET account_name = ?,
                    account_uid = ?,
                    account_namespace = ?,
                    auto_renewable = ?,
                    token_expires_at = ?,
                    renewal_status = ?,
                    renewal_message = ?,
                    next_retry_at = NULL,
                    consecutive_failures = 0,
                    updated_at = CURRENT_TIMESTAMP
                WHERE namespace = ? AND revision = ? AND version = ?
                  AND kubernetes_url = ? AND kubernetes_ca = ?
                """, identity.accountName(), identity.accountUid(), identity.accountNamespace(),
                renewable, toOffset(tokenExpiresAt), status, truncate(msg, 500),
                ns, expectedRevision, expectedVersion, url, ca);
        if (updated != 1) return false;
        recordAudit(actor, renewable ? "PROJECT_INSPECTION_ENROLLED" : "PROJECT_INSPECTION_VERIFIED", "SUCCESS");
        return true;
    }

    public List<ProjectView> list() {
        return database.query(
                PROJECT_VIEW_SELECT + " ORDER BY p.name ASC, p.namespace ASC",
                this::mapProjectView);
    }

    public ProjectView get(String rawNamespace) {
        String ns = normalizeNamespace(rawNamespace);
        return database.query(
                PROJECT_VIEW_SELECT + " WHERE p.namespace = ?",
                this::mapProjectView,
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
        return saveConnection(rawNamespace, input, null, actor);
    }

    @Transactional
    public ProjectView saveConnection(
            String rawNamespace,
            ProjectConnectionInput input,
            InspectionCredentialVerifier.Identity verifiedIdentity,
            String actor) {
        String ns = normalizeNamespace(rawNamespace);
        if (!cipher.available()) throw ConnectionProblem.unavailable();
        String kubeUrl = input.kubernetesUrl().trim();
        String kubeCa = input.kubernetesCa().trim();
        String promUrl = input.prometheusUrl().trim();
        String promCa = input.prometheusCa().trim();
        String promAuthMode = input.normalizedPrometheusAuthMode();

        validateClusterEndpoint(kubeUrl, kubeCa);
        if (!promUrl.isBlank()) policy.validate(promUrl, true);
        ConnectionStore.validateCertificate(promCa);
        ConnectionStore.validatePrometheusAuthMode(promAuthMode, kubeUrl, promUrl);

        ensureProjectExists(ns);
        database.queryForList("SELECT namespace FROM project WHERE namespace = ? FOR UPDATE", String.class, ns);
        StoredConnection previous = readConnection(ns);
        if ((previous == null ? 0 : previous.revision()) != input.revision()) throw ConnectionProblem.conflict();
        if (previous != null && ((!origin(previous.kubeUrl()).equals(origin(kubeUrl)) && input.kubernetesToken().isEmpty())
                || ("INDEPENDENT".equals(promAuthMode) && !promUrl.isBlank() && !previous.promToken().isEmpty()
                && !origin(previous.promUrl()).equals(origin(promUrl)) && input.prometheusToken().isEmpty()))) {
            throw new ConnectionProblem(400, "REPLACEMENT_TOKEN_REQUIRED",
                    "Enter a replacement token when changing an authenticated endpoint.");
        }

        boolean kubeTokenProvided = !input.kubernetesToken().isEmpty();
        boolean kubeEndpointChanged = previous != null && (!previous.kubeUrl().equals(kubeUrl) || !previous.kubeCa().equals(kubeCa));
        String kubeToken = !kubeTokenProvided
                ? (previous == null ? "" : previous.kubeToken())
                : cipher.seal(input.kubernetesToken(), "project:" + ns + ":kube");
        if (kubeToken.isEmpty()) throw ConnectionProblem.invalid();

        String promToken;
        long nextPromVersion;
        if ("SHARED_KUBERNETES".equals(promAuthMode) || promUrl.isBlank()) {
            promToken = "";
            nextPromVersion = previous == null ? 1 : previous.promVersion();
        } else if (!input.prometheusToken().isEmpty()) {
            promToken = cipher.seal(input.prometheusToken(), "project:" + ns + ":prom");
            nextPromVersion = previous == null ? 1 : previous.promVersion() + 1;
        } else {
            promToken = previous == null ? "" : previous.promToken();
            nextPromVersion = previous == null ? 1 : previous.promVersion();
        }

        long nextVersion = previous == null ? 1 : (kubeTokenProvided ? previous.version() + 1 : previous.version());
        Instant declaredExpiry = input.parsedTokenExpiresAt();
        Instant tokenExpiresAt = kubeTokenProvided
                ? ConnectionStore.resolveInitialTokenExpiry(input.kubernetesToken(), declaredExpiry)
                : (previous == null ? null : previous.tokenExpiresAt());

        String accountName;
        String accountUid;
        String accountNamespace;
        boolean autoRenewable;
        String renewalStatus;
        String renewalMessage;
        Instant lastRenewedAt;
        if (verifiedIdentity != null) {
            accountName = verifiedIdentity.accountName();
            accountUid = verifiedIdentity.accountUid();
            accountNamespace = verifiedIdentity.accountNamespace();
            autoRenewable = verifiedIdentity.selfRenewable();
            renewalStatus = autoRenewable ? "READY" : "PERMISSION_DENIED";
            renewalMessage = autoRenewable ? null
                    : "Inspection identity verified, but the ServiceAccount lacks RBAC to renew its own token (resources: [serviceaccounts/token], resourceNames: ["
                            + verifiedIdentity.serviceAccountName() + "], verbs: [create] in namespace " + verifiedIdentity.accountNamespace() + ").";
            lastRenewedAt = previous != null && !kubeTokenProvided ? previous.lastRenewedAt() : null;
        } else if (previous != null && !kubeTokenProvided && !kubeEndpointChanged) {
            accountName = previous.accountName();
            accountUid = previous.accountUid();
            accountNamespace = previous.accountNamespace();
            autoRenewable = previous.autoRenewable();
            renewalStatus = previous.renewalStatus();
            renewalMessage = previous.renewalMessage();
            lastRenewedAt = previous.lastRenewedAt();
        } else {
            accountName = null;
            accountUid = null;
            accountNamespace = null;
            autoRenewable = false;
            renewalStatus = "NOT_ENROLLED";
            renewalMessage = null;
            lastRenewedAt = null;
        }

        if (previous == null) {
            try {
                database.update("""
                        INSERT INTO project_connection(
                            namespace, version, prometheus_version, prometheus_auth_mode,
                            kubernetes_url, kubernetes_ca, kubernetes_token,
                            prometheus_url, prometheus_ca, prometheus_token,
                            account_name, account_uid, account_namespace, auto_renewable,
                            token_expires_at, renewal_status, renewal_message, last_renewed_at,
                            next_retry_at, consecutive_failures)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)
                        """, ns, nextVersion, nextPromVersion, promAuthMode,
                        kubeUrl, kubeCa, kubeToken, promUrl, promCa, promToken,
                        accountName, accountUid, accountNamespace, autoRenewable,
                        toOffset(tokenExpiresAt), renewalStatus, truncate(renewalMessage, 500), toOffset(lastRenewedAt));
            } catch (DuplicateKeyException conflict) {
                throw ConnectionProblem.conflict();
            }
        } else if (database.update("""
                UPDATE project_connection
                SET revision = revision + 1,
                    version = ?,
                    prometheus_version = ?,
                    prometheus_auth_mode = ?,
                    kubernetes_url = ?,
                    kubernetes_ca = ?,
                    kubernetes_token = ?,
                    prometheus_url = ?,
                    prometheus_ca = ?,
                    prometheus_token = ?,
                    account_name = ?,
                    account_uid = ?,
                    account_namespace = ?,
                    auto_renewable = ?,
                    token_expires_at = ?,
                    renewal_status = ?,
                    renewal_message = ?,
                    last_renewed_at = ?,
                    next_retry_at = NULL,
                    consecutive_failures = 0,
                    updated_at = CURRENT_TIMESTAMP
                WHERE namespace = ? AND revision = ?
                """, nextVersion, nextPromVersion, promAuthMode,
                kubeUrl, kubeCa, kubeToken, promUrl, promCa, promToken,
                accountName, accountUid, accountNamespace, autoRenewable,
                toOffset(tokenExpiresAt), renewalStatus, truncate(renewalMessage, 500), toOffset(lastRenewedAt),
                ns, input.revision()) != 1) {
            throw ConnectionProblem.conflict();
        }
        recordAudit(actor, "PROJECT_CONNECTION_SAVED");
        return get(ns);
    }

    @Transactional
    public ProjectView deleteConnection(String rawNamespace, String actor) {
        String ns = normalizeNamespace(rawNamespace);
        database.queryForList("SELECT namespace FROM project WHERE namespace = ? FOR UPDATE", String.class, ns);
        if (runs != null && runs.hasActiveOrUnresolvedRunInNamespace(ns)) {
            throw new ConnectionProblem(409, "CONNECTION_IN_USE",
                    "Wait for active or unresolved runs in this project to finish before disconnecting it.");
        }
        int deleted = database.update("DELETE FROM project_connection WHERE namespace = ?", ns);
        if (deleted > 0) recordAudit(actor, "PROJECT_CONNECTION_REMOVED");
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
                SELECT c.revision AS conn_revision, c.version AS conn_version,
                       c.prometheus_version AS conn_prom_version, c.prometheus_auth_mode AS conn_prom_auth_mode,
                       c.kubernetes_url AS conn_kube_url, c.kubernetes_ca AS conn_kube_ca,
                       c.kubernetes_token AS conn_kube_token, c.prometheus_url AS conn_prom_url,
                       c.prometheus_ca AS conn_prom_ca, c.prometheus_token AS conn_prom_token,
                       c.account_name AS conn_account_name, c.account_uid AS conn_account_uid,
                       c.auto_renewable AS conn_auto_renewable, c.token_expires_at AS conn_token_expires_at,
                       c.renewal_status AS conn_renewal_status, c.renewal_message AS conn_renewal_message,
                       c.last_renewed_at AS conn_last_renewed_at, c.updated_at AS conn_updated_at,
                       w.revision AS worker_revision, w.version AS worker_version, w.kubernetes_url AS worker_url,
                       w.kubernetes_ca AS worker_ca, w.kubernetes_token AS worker_token, w.runner_namespace AS worker_ns,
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
            Instant soon = Instant.now().plusSeconds(900);
            ConnectionStore.WorkerView workerView = null;
            if (hasWorkerRow) {
                String workerToken = row.getString("worker_token");
                Instant workerExp = cipher.available() && workerToken != null && !workerToken.isEmpty()
                        ? JwtExpiry.extractExpiry(openToken(workerToken, "project:" + ns + ":execution"))
                        : null;
                workerView = new ConnectionStore.WorkerView(
                        workerRevision,
                        row.getLong("worker_version"),
                        row.getString("worker_url"),
                        row.getString("worker_ca"),
                        row.getString("worker_ns"),
                        row.getString("worker_account_name"),
                        row.getString("worker_account_uid"),
                        false,
                        true,
                        workerExp,
                        workerExp != null ? !workerExp.isAfter(soon) : null);
            }
            if (!hasConnRow) {
                return new ConnectionStore.View(0, "", "", false, "", "", false, null, workerView, false);
            }
            String kubeToken = row.getString("conn_kube_token");
            String promToken = row.getString("conn_prom_token");
            String promAuthMode = Objects.requireNonNullElse(row.getString("conn_prom_auth_mode"), "INDEPENDENT");
            boolean sharedProm = "SHARED_KUBERNETES".equals(promAuthMode);
            Instant kubeExp = toInstant(row.getObject("conn_token_expires_at", OffsetDateTime.class));
            if (kubeExp == null && cipher.available() && kubeToken != null && !kubeToken.isEmpty()) {
                kubeExp = JwtExpiry.extractExpiry(openToken(kubeToken, "project:" + ns + ":kube"));
            }
            Instant promExp = sharedProm
                    ? kubeExp
                    : (cipher.available() && promToken != null && !promToken.isEmpty()
                            ? JwtExpiry.extractExpiry(openToken(promToken, "project:" + ns + ":prom"))
                            : null);
            OffsetDateTime updated = row.getObject("conn_updated_at", OffsetDateTime.class);
            return new ConnectionStore.View(
                    connRevision,
                    row.getString("conn_kube_url"),
                    row.getString("conn_kube_ca"),
                    kubeToken != null && !kubeToken.isEmpty(),
                    row.getString("conn_prom_url"),
                    row.getString("conn_prom_ca"),
                    sharedProm ? (kubeToken != null && !kubeToken.isEmpty()) : (promToken != null && !promToken.isEmpty()),
                    updated == null ? null : updated.toInstant(),
                    workerView,
                    true,
                    kubeExp,
                    kubeExp != null ? !kubeExp.isAfter(soon) : null,
                    promExp,
                    promExp != null ? !promExp.isAfter(soon) : null,
                    row.getLong("conn_version"),
                    row.getLong("conn_prom_version"),
                    promAuthMode,
                    row.getString("conn_account_name"),
                    row.getString("conn_account_uid"),
                    row.getBoolean("conn_auto_renewable"),
                    Objects.requireNonNullElse(row.getString("conn_renewal_status"), "NOT_ENROLLED"),
                    row.getString("conn_renewal_message"),
                    toInstant(row.getObject("conn_last_renewed_at", OffsetDateTime.class)));
        }, ns).stream().filter(Objects::nonNull).findFirst().orElse(null);
    }

    ConnectionStore.Material readMaterialForNamespace(String namespace) {
        String ns = safeNamespace(namespace);
        if (ns == null) return null;
        StoredConnection conn = readConnection(ns);
        if (conn == null) return null;
        String kube = openToken(conn.kubeToken(), "project:" + ns + ":kube");
        boolean sharedProm = "SHARED_KUBERNETES".equals(conn.promAuthMode());
        String prom = sharedProm ? kube : openToken(conn.promToken(), "project:" + ns + ":prom");
        String effectivePromCa = sharedProm && conn.promCa().isBlank() ? conn.kubeCa() : conn.promCa();
        boolean promUnavailable = sharedProm ? (kube == null) : (prom == null);
        return new ConnectionStore.Material(
                conn.revision(), conn.version(), conn.promAuthMode(),
                conn.kubeUrl(), conn.kubeCa(), kube,
                conn.promUrl(), effectivePromCa, prom, kube == null, promUnavailable);
    }

    ConnectionStore.KubernetesMaterial readInspectionKubeForNamespace(String namespace) {
        String ns = safeNamespace(namespace);
        if (ns == null) return null;
        StoredConnection conn = readConnection(ns);
        if (conn == null || conn.kubeToken().isEmpty()) return null;
        return new ConnectionStore.KubernetesMaterial(
                conn.revision(), conn.version(), conn.kubeUrl(), conn.kubeCa(),
                cipher.open(conn.kubeToken(), "project:" + ns + ":kube"));
    }

    ConnectionStore.KubernetesMaterial readWorkerKubeForNamespace(String namespace) {
        String ns = safeNamespace(namespace);
        if (ns == null) return null;
        StoredWorker worker = readWorker(ns);
        if (worker == null) return null;
        return new ConnectionStore.KubernetesMaterial(
                worker.view().revision(), worker.view().version(), worker.view().url(), worker.view().ca(),
                cipher.open(worker.token(), "project:" + ns + ":execution"));
    }

    // ── Helpers ──

    private void ensureProjectExists(String ns) {
        database.update("""
                INSERT INTO project(namespace, name) VALUES (?, ?)
                ON CONFLICT (namespace) DO NOTHING
                """, ns, ns);
    }

    private StoredConnection readConnection(String ns) {
        return database.query("""
                SELECT revision, version, prometheus_version, prometheus_auth_mode,
                       kubernetes_url, kubernetes_ca, kubernetes_token,
                       prometheus_url, prometheus_ca, prometheus_token,
                       account_name, account_uid, account_namespace, auto_renewable,
                       token_expires_at, renewal_status, renewal_message,
                       last_renewed_at, next_retry_at, consecutive_failures, updated_at
                FROM project_connection WHERE namespace = ?
                """, (row, i) -> new StoredConnection(
                row.getLong("revision"),
                row.getLong("version"),
                row.getLong("prometheus_version"),
                Objects.requireNonNullElse(row.getString("prometheus_auth_mode"), "INDEPENDENT"),
                row.getString("kubernetes_url"),
                row.getString("kubernetes_ca"),
                row.getString("kubernetes_token"),
                row.getString("prometheus_url"),
                row.getString("prometheus_ca"),
                row.getString("prometheus_token"),
                row.getString("account_name"),
                row.getString("account_uid"),
                row.getString("account_namespace"),
                row.getBoolean("auto_renewable"),
                toInstant(row.getObject("token_expires_at", OffsetDateTime.class)),
                Objects.requireNonNullElse(row.getString("renewal_status"), "NOT_ENROLLED"),
                row.getString("renewal_message"),
                toInstant(row.getObject("last_renewed_at", OffsetDateTime.class)),
                toInstant(row.getObject("next_retry_at", OffsetDateTime.class)),
                row.getInt("consecutive_failures"),
                row.getObject("updated_at", OffsetDateTime.class).toInstant()), ns)
                .stream().findFirst().orElse(null);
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

    private ProjectView mapProjectView(ResultSet row, int index) throws SQLException {
        String ns = row.getString("namespace");
        long connRevision = row.getLong("conn_revision");
        boolean hasConnRow = !row.wasNull();
        String connKubeToken = row.getString("conn_kube_token");
        String connPromToken = row.getString("conn_prom_token");
        String promAuthMode = hasConnRow
                ? Objects.requireNonNullElse(row.getString("conn_prom_auth_mode"), "INDEPENDENT")
                : "INDEPENDENT";
        boolean sharedProm = "SHARED_KUBERNETES".equals(promAuthMode);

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

        boolean hasCluster = hasConnRow && connKubeToken != null && !connKubeToken.isEmpty();
        Instant soon = Instant.now().plusSeconds(900);
        Instant kubeExp = hasConnRow ? toInstant(row.getObject("conn_token_expires_at", OffsetDateTime.class)) : null;
        if (kubeExp == null && hasCluster && cipher != null && cipher.available()) {
            kubeExp = JwtExpiry.extractExpiry(openToken(connKubeToken, "project:" + ns + ":kube"));
        }
        Instant promExp = null;
        if (hasConnRow) {
            if (sharedProm) {
                promExp = kubeExp;
            } else if (connPromToken != null && !connPromToken.isEmpty() && cipher != null && cipher.available()) {
                promExp = JwtExpiry.extractExpiry(openToken(connPromToken, "project:" + ns + ":prom"));
            }
        }

        return new ProjectView(
                ns,
                row.getString("name"),
                row.getString("default_base_url"),
                row.getBoolean("production_locked"),
                row.getLong("revision"),
                row.getObject("updated_at", OffsetDateTime.class).toInstant(),
                hasCluster,
                hasConnRow ? connRevision : 0,
                hasConnRow && row.getString("conn_kube_url") != null ? row.getString("conn_kube_url") : "",
                hasConnRow && row.getString("conn_kube_ca") != null ? row.getString("conn_kube_ca") : "",
                hasConnRow && row.getString("conn_prom_url") != null ? row.getString("conn_prom_url") : "",
                hasConnRow && row.getString("conn_prom_ca") != null ? row.getString("conn_prom_ca") : "",
                hasConnRow && (sharedProm ? hasCluster : (connPromToken != null && !connPromToken.isEmpty())),
                worker,
                hasConnRow ? row.getLong("conn_version") : 0,
                hasConnRow ? row.getLong("conn_prom_version") : 0,
                promAuthMode,
                hasConnRow ? row.getString("conn_account_name") : null,
                hasConnRow ? row.getString("conn_account_uid") : null,
                hasConnRow && row.getBoolean("conn_auto_renewable"),
                kubeExp,
                kubeExp != null ? !kubeExp.isAfter(soon) : null,
                promExp,
                promExp != null ? !promExp.isAfter(soon) : null,
                hasConnRow ? Objects.requireNonNullElse(row.getString("conn_renewal_status"), "NOT_ENROLLED") : "NOT_ENROLLED",
                hasConnRow ? row.getString("conn_renewal_message") : null,
                hasConnRow ? toInstant(row.getObject("conn_last_renewed_at", OffsetDateTime.class)) : null);
    }

    private void recordAudit(String actor, String action) {
        recordAudit(actor, action, "SUCCESS");
    }

    private void recordAudit(String actor, String action, String outcome) {
        if (actor == null || actor.isBlank()) return;
        AuditLog.record(database, actor, action, "PROJECT", null, outcome);
    }

    private String openToken(String sealed, String scope) {
        try { return sealed == null || sealed.isEmpty() ? "" : cipher.open(sealed, scope); }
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

    private static Instant toInstant(OffsetDateTime value) {
        return value == null ? null : value.toInstant();
    }

    private static OffsetDateTime toOffset(Instant value) {
        return value == null ? null : OffsetDateTime.ofInstant(value, ZoneOffset.UTC);
    }

    private static String truncate(String value, int maxLen) {
        if (value == null) return null;
        return value.length() <= maxLen ? value : value.substring(0, maxLen);
    }
}
