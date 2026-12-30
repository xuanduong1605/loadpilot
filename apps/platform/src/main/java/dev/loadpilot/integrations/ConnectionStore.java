package dev.loadpilot.integrations;

import com.fasterxml.jackson.annotation.JsonInclude;
import dev.loadpilot.audit.AuditLog;
import dev.loadpilot.audit.TargetAudit;
import dev.loadpilot.experiments.RunIntents;
import dev.loadpilot.targets.Target;
import dev.loadpilot.targets.TargetStore;
import java.io.ByteArrayInputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.cert.CertificateException;
import java.security.cert.CertificateFactory;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Objects;
import java.util.UUID;
import java.util.regex.Pattern;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ConnectionStore {
    private static final Pattern K8S_SERVICE_PROXY_PATH = Pattern.compile(
            "^/api/v1/namespaces/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)/services/((?:(?:http|https):)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)?)/proxy/?$");

    record SharedPrometheusProxy(String namespace, String serviceTarget) {}

    private final JdbcTemplate database;
    private final TargetStore targets;
    private final TargetAudit audit;
    private final SecretCipher cipher;
    private final EndpointPolicy policy;
    private final RunIntents runs;
    private final ProjectStore projects;

    public ConnectionStore(JdbcTemplate database, TargetStore targets, TargetAudit audit, SecretCipher cipher, EndpointPolicy policy, RunIntents runs) {
        this(database, targets, audit, cipher, policy, runs, null);
    }

    @Autowired
    public ConnectionStore(JdbcTemplate database, TargetStore targets, TargetAudit audit, SecretCipher cipher, EndpointPolicy policy, RunIntents runs, ProjectStore projects) {
        this.database = database; this.targets = targets; this.audit = audit; this.cipher = cipher; this.policy = policy; this.runs = runs; this.projects = projects;
    }

    public record View(
            long revision, String kubernetesUrl, String kubernetesCa, boolean hasKubernetesToken,
            String prometheusUrl, String prometheusCa, boolean hasPrometheusToken, Instant updatedAt,
            WorkerView worker, boolean inherited,
            @JsonInclude(JsonInclude.Include.NON_NULL) Instant kubernetesTokenExpiresAt,
            @JsonInclude(JsonInclude.Include.NON_NULL) Boolean kubernetesTokenExpiringSoon,
            @JsonInclude(JsonInclude.Include.NON_NULL) Instant prometheusTokenExpiresAt,
            @JsonInclude(JsonInclude.Include.NON_NULL) Boolean prometheusTokenExpiringSoon,
            long version,
            long prometheusVersion,
            String prometheusAuthMode,
            @JsonInclude(JsonInclude.Include.NON_NULL) String inspectionAccountName,
            @JsonInclude(JsonInclude.Include.NON_NULL) String inspectionAccountUid,
            boolean inspectionAutoRenewable,
            String inspectionRenewalStatus,
            @JsonInclude(JsonInclude.Include.NON_NULL) String inspectionRenewalMessage,
            @JsonInclude(JsonInclude.Include.NON_NULL) Instant inspectionLastRenewedAt) {
        public View(long revision, String kubernetesUrl, String kubernetesCa, boolean hasKubernetesToken,
                    String prometheusUrl, String prometheusCa, boolean hasPrometheusToken, Instant updatedAt,
                    WorkerView worker, boolean inherited,
                    Instant kubernetesTokenExpiresAt, Boolean kubernetesTokenExpiringSoon,
                    Instant prometheusTokenExpiresAt, Boolean prometheusTokenExpiringSoon) {
            this(revision, kubernetesUrl, kubernetesCa, hasKubernetesToken, prometheusUrl, prometheusCa, hasPrometheusToken,
                    updatedAt, worker, inherited, kubernetesTokenExpiresAt, kubernetesTokenExpiringSoon,
                    prometheusTokenExpiresAt, prometheusTokenExpiringSoon,
                    revision > 0 ? 1 : 0, revision > 0 ? 1 : 0, "INDEPENDENT",
                    null, null, false, "NOT_ENROLLED", null, null);
        }
        public View(long revision, String kubernetesUrl, String kubernetesCa, boolean hasKubernetesToken,
                    String prometheusUrl, String prometheusCa, boolean hasPrometheusToken, Instant updatedAt,
                    WorkerView worker, boolean inherited) {
            this(revision, kubernetesUrl, kubernetesCa, hasKubernetesToken, prometheusUrl, prometheusCa, hasPrometheusToken,
                    updatedAt, worker, inherited, null, null, null, null);
        }
        public View(long revision, String kubernetesUrl, String kubernetesCa, boolean hasKubernetesToken,
                    String prometheusUrl, String prometheusCa, boolean hasPrometheusToken, Instant updatedAt,
                    WorkerView worker) {
            this(revision, kubernetesUrl, kubernetesCa, hasKubernetesToken, prometheusUrl, prometheusCa, hasPrometheusToken,
                    updatedAt, worker, false, null, null, null, null);
        }
        public View(long revision, String kubernetesUrl, String kubernetesCa, boolean hasKubernetesToken,
                    String prometheusUrl, String prometheusCa, boolean hasPrometheusToken, Instant updatedAt) {
            this(revision, kubernetesUrl, kubernetesCa, hasKubernetesToken, prometheusUrl, prometheusCa, hasPrometheusToken,
                    updatedAt, hasKubernetesToken ? new WorkerView(revision, 1, kubernetesUrl, kubernetesCa, null, null, null, true, false) : null, false, null, null, null, null);
        }
        View asRenewing() {
            return new View(
                    revision, kubernetesUrl, kubernetesCa, hasKubernetesToken,
                    prometheusUrl, prometheusCa, hasPrometheusToken, updatedAt,
                    worker, inherited, kubernetesTokenExpiresAt, kubernetesTokenExpiringSoon,
                    prometheusTokenExpiresAt, prometheusTokenExpiringSoon,
                    version, prometheusVersion, prometheusAuthMode,
                    inspectionAccountName, inspectionAccountUid, inspectionAutoRenewable,
                    "RENEWING", "Automatic inspection token renewal is in progress.", inspectionLastRenewedAt);
        }
    }

    public record WorkerView(long revision, long version, String url, String ca, String namespace,
                             String accountName, String accountUid, boolean legacy, boolean inherited,
                             @JsonInclude(JsonInclude.Include.NON_NULL) Instant tokenExpiresAt,
                             @JsonInclude(JsonInclude.Include.NON_NULL) Boolean tokenExpiringSoon) {
        public WorkerView(long revision, long version, String url, String ca, String namespace,
                          String accountName, String accountUid, boolean legacy, boolean inherited) {
            this(revision, version, url, ca, namespace, accountName, accountUid, legacy, inherited, null, null);
        }
        public WorkerView(long revision, long version, String url, String ca, String namespace,
                          String accountName, String accountUid, boolean legacy) {
            this(revision, version, url, ca, namespace, accountName, accountUid, legacy, false, null, null);
        }
    }

    public record Material(long revision, long version, String prometheusAuthMode,
                           String kubernetesUrl, String kubernetesCa, String kubernetesToken,
                           String prometheusUrl, String prometheusCa, String prometheusToken,
                           boolean kubernetesUnavailable, boolean prometheusUnavailable) {
        public Material(long revision, String kubernetesUrl, String kubernetesCa, String kubernetesToken,
                        String prometheusUrl, String prometheusCa, String prometheusToken,
                        boolean kubernetesUnavailable, boolean prometheusUnavailable) {
            this(revision, 1, "INDEPENDENT", kubernetesUrl, kubernetesCa, kubernetesToken,
                    prometheusUrl, prometheusCa, prometheusToken, kubernetesUnavailable, prometheusUnavailable);
        }
        public Material(long revision, String kubernetesUrl, String kubernetesCa, String kubernetesToken,
                        String prometheusUrl, String prometheusCa, String prometheusToken) {
            this(revision, 1, "INDEPENDENT", kubernetesUrl, kubernetesCa, kubernetesToken,
                    prometheusUrl, prometheusCa, prometheusToken, false, false);
        }
        @Override public String toString() { return "ConnectionMaterial[credentials=redacted]"; }
    }

    private record Stored(
            long revision, long version, long promVersion, String promAuthMode,
            String kubeUrl, String kubeCa, String kubeToken,
            String promUrl, String promCa, String promToken,
            String accountName, String accountUid, String accountNamespace,
            boolean autoRenewable, Instant tokenExpiresAt,
            String renewalStatus, String renewalMessage, Instant lastRenewedAt,
            Instant nextRetryAt, int consecutiveFailures, Instant updated) {}

    private record WorkerStored(WorkerView view, String token) {}

    private Stored read(UUID id) {
        return database.query("SELECT * FROM system_connection WHERE target_id=?", (row, index) -> new Stored(
                row.getLong("revision"),
                row.getLong("version"),
                row.getLong("prometheus_version"),
                Objects.requireNonNullElse(row.getString("prometheus_auth_mode"), "INDEPENDENT"),
                row.getString("kubernetes_url"), row.getString("kubernetes_ca"), row.getString("kubernetes_token"),
                row.getString("prometheus_url"), row.getString("prometheus_ca"), row.getString("prometheus_token"),
                row.getString("account_name"), row.getString("account_uid"), row.getString("account_namespace"),
                row.getBoolean("auto_renewable"),
                toInstant(row.getObject("token_expires_at", OffsetDateTime.class)),
                Objects.requireNonNullElse(row.getString("renewal_status"), "NOT_ENROLLED"),
                row.getString("renewal_message"),
                toInstant(row.getObject("last_renewed_at", OffsetDateTime.class)),
                toInstant(row.getObject("next_retry_at", OffsetDateTime.class)),
                row.getInt("consecutive_failures"),
                row.getObject("updated_at", OffsetDateTime.class).toInstant()), id).stream().findFirst().orElse(null);
    }

    private record DirectRows(Stored connection, WorkerStored worker) {}

    record TargetView(View view, String namespace) {}

    private DirectRows readDirect(UUID id) {
        return database.query("""
                SELECT c.revision AS c_revision, c.version AS c_version, c.prometheus_version AS c_prom_version,
                       c.prometheus_auth_mode AS c_prom_auth_mode, c.kubernetes_url AS c_kube_url,
                       c.kubernetes_ca AS c_kube_ca, c.kubernetes_token AS c_kube_token,
                       c.prometheus_url AS c_prom_url, c.prometheus_ca AS c_prom_ca,
                       c.prometheus_token AS c_prom_token, c.account_name AS c_account_name,
                       c.account_uid AS c_account_uid, c.account_namespace AS c_account_namespace,
                       c.auto_renewable AS c_auto_renewable, c.token_expires_at AS c_token_expires_at,
                       c.renewal_status AS c_renewal_status, c.renewal_message AS c_renewal_message,
                       c.last_renewed_at AS c_last_renewed_at, c.next_retry_at AS c_next_retry_at,
                       c.consecutive_failures AS c_consecutive_failures, c.updated_at AS c_updated_at,
                       w.revision AS w_revision, w.version AS w_version, w.kubernetes_url AS w_kube_url,
                       w.kubernetes_ca AS w_kube_ca, w.runner_namespace AS w_runner_namespace,
                       w.account_name AS w_account_name, w.account_uid AS w_account_uid,
                       w.legacy AS w_legacy, w.kubernetes_token AS w_kube_token
                FROM (SELECT ?::uuid AS target_id) q
                LEFT JOIN system_connection c ON c.target_id = q.target_id
                LEFT JOIN worker_connection w ON w.target_id = q.target_id
                """, (row, index) -> {
            long cRev = row.getLong("c_revision");
            Stored conn = row.wasNull() ? null : new Stored(
                    cRev, row.getLong("c_version"), row.getLong("c_prom_version"),
                    Objects.requireNonNullElse(row.getString("c_prom_auth_mode"), "INDEPENDENT"),
                    row.getString("c_kube_url"), row.getString("c_kube_ca"), row.getString("c_kube_token"),
                    row.getString("c_prom_url"), row.getString("c_prom_ca"), row.getString("c_prom_token"),
                    row.getString("c_account_name"), row.getString("c_account_uid"), row.getString("c_account_namespace"),
                    row.getBoolean("c_auto_renewable"),
                    toInstant(row.getObject("c_token_expires_at", OffsetDateTime.class)),
                    Objects.requireNonNullElse(row.getString("c_renewal_status"), "NOT_ENROLLED"),
                    row.getString("c_renewal_message"),
                    toInstant(row.getObject("c_last_renewed_at", OffsetDateTime.class)),
                    toInstant(row.getObject("c_next_retry_at", OffsetDateTime.class)),
                    row.getInt("c_consecutive_failures"),
                    row.getObject("c_updated_at", OffsetDateTime.class).toInstant());
            long wRev = row.getLong("w_revision");
            WorkerStored worker = row.wasNull() ? null : new WorkerStored(
                    new WorkerView(wRev, row.getLong("w_version"), row.getString("w_kube_url"),
                            row.getString("w_kube_ca"), row.getString("w_runner_namespace"),
                            row.getString("w_account_name"), row.getString("w_account_uid"), row.getBoolean("w_legacy")),
                    row.getString("w_kube_token"));
            return new DirectRows(conn, worker);
        }, id).stream().findFirst().orElse(new DirectRows(null, null));
    }

    public View view(UUID id) {
        return viewWithNamespace(id).view();
    }

    TargetView viewWithNamespace(UUID id) {
        var target = targets.get(id);
        DirectRows direct = readDirect(id);
        Stored stored = direct.connection();
        WorkerStored execution = direct.worker();
        Instant soon = Instant.now().plusSeconds(900);
        WorkerView worker = null;
        if (execution != null) {
            var base = execution.view;
            Instant workerExp = cipher.available()
                    ? JwtExpiry.extractExpiry(openInspectionToken(execution.token, id + (base.legacy() ? ":kube" : ":execution")))
                    : null;
            worker = new WorkerView(base.revision(), base.version(), base.url(), base.ca(), base.namespace(),
                    base.accountName(), base.accountUid(), base.legacy(), base.inherited(),
                    workerExp, workerExp != null ? !workerExp.isAfter(soon) : null);
        }
        View projectView = (stored == null || worker == null) && projects != null
                ? projects.readConnectionViewForNamespace(target.namespace()) : null;
        if (worker == null && projectView != null && projectView.worker() != null) {
            var pw = projectView.worker();
            worker = pw.inherited() ? pw : new WorkerView(pw.revision(), pw.version(), pw.url(), pw.ca(),
                    pw.namespace(), pw.accountName(), pw.accountUid(), pw.legacy(), true,
                    pw.tokenExpiresAt(), pw.tokenExpiringSoon());
        }
        if (stored == null) {
            if (projectView != null && projectView.hasKubernetesToken()) {
                return new TargetView(new View(
                        projectView.revision(), projectView.kubernetesUrl(), projectView.kubernetesCa(),
                        projectView.hasKubernetesToken(), projectView.prometheusUrl(), projectView.prometheusCa(),
                        projectView.hasPrometheusToken(), projectView.updatedAt(), worker, true,
                        projectView.kubernetesTokenExpiresAt(), projectView.kubernetesTokenExpiringSoon(),
                        projectView.prometheusTokenExpiresAt(), projectView.prometheusTokenExpiringSoon(),
                        projectView.version(), projectView.prometheusVersion(), projectView.prometheusAuthMode(),
                        projectView.inspectionAccountName(), projectView.inspectionAccountUid(),
                        projectView.inspectionAutoRenewable(), projectView.inspectionRenewalStatus(),
                        projectView.inspectionRenewalMessage(), projectView.inspectionLastRenewedAt()), target.namespace());
            }
            return new TargetView(new View(0, "", "", false, "", "", false, null, worker, false), target.namespace());
        }
        boolean sharedProm = "SHARED_KUBERNETES".equals(stored.promAuthMode);
        Instant kubeExp = stored.tokenExpiresAt;
        if (kubeExp == null && cipher.available()) {
            kubeExp = JwtExpiry.extractExpiry(openInspectionToken(stored.kubeToken, id + ":kube"));
        }
        Instant promExp = sharedProm
                ? kubeExp
                : (cipher.available() ? JwtExpiry.extractExpiry(openInspectionToken(stored.promToken, id + ":prom")) : null);
        return new TargetView(new View(
                stored.revision, stored.kubeUrl, stored.kubeCa, !stored.kubeToken.isEmpty(),
                stored.promUrl, stored.promCa, sharedProm ? !stored.kubeToken.isEmpty() : !stored.promToken.isEmpty(),
                stored.updated, worker, false,
                kubeExp, kubeExp != null ? !kubeExp.isAfter(soon) : null,
                promExp, promExp != null ? !promExp.isAfter(soon) : null,
                stored.version, stored.promVersion, stored.promAuthMode,
                stored.accountName, stored.accountUid, stored.autoRenewable,
                stored.renewalStatus, stored.renewalMessage, stored.lastRenewedAt), target.namespace());
    }

    private WorkerStored readWorker(UUID id) {
        return database.query("SELECT * FROM worker_connection WHERE target_id=?", (row, index) -> new WorkerStored(
                new WorkerView(row.getLong("revision"), row.getLong("version"), row.getString("kubernetes_url"), row.getString("kubernetes_ca"),
                        row.getString("runner_namespace"), row.getString("account_name"), row.getString("account_uid"), row.getBoolean("legacy")),
                row.getString("kubernetes_token")), id).stream().findFirst().orElse(null);
    }

    /** Reads only the target's direct worker credential row without falling back to the project's shared worker. */
    WorkerView directWorkerView(UUID id) {
        targets.get(id);
        var execution = readWorker(id);
        return execution == null ? null : execution.view;
    }

    boolean hasDirectConnection(UUID id) {
        return read(id) != null;
    }

    public Material material(UUID id) {
        Stored stored = read(id);
        if (stored == null) {
            return projects == null ? null : projects.readMaterialForNamespace(targets.get(id).namespace());
        }
        String kube = openInspectionToken(stored.kubeToken, id + ":kube");
        boolean sharedProm = "SHARED_KUBERNETES".equals(stored.promAuthMode);
        String prom = sharedProm ? kube : openInspectionToken(stored.promToken, id + ":prom");
        String effectivePromCa = sharedProm && stored.promCa.isBlank() ? stored.kubeCa : stored.promCa;
        boolean promUnavailable = sharedProm ? (kube == null) : (prom == null);
        return new Material(stored.revision, stored.version, stored.promAuthMode,
                stored.kubeUrl, stored.kubeCa, kube,
                stored.promUrl, effectivePromCa, prom,
                kube == null, promUnavailable);
    }

    private String openInspectionToken(String sealed, String scope) {
        try { return sealed == null || sealed.isEmpty() ? "" : cipher.open(sealed, scope); }
        catch (ConnectionProblem unavailable) { return null; }
    }

    public record KubernetesMaterial(long revision, long version, String url, String ca, String token) {
        public KubernetesMaterial(long revision, String url, String ca, String token) {
            this(revision, 1, url, ca, token);
        }
        @Override public String toString() { return "KubernetesMaterial[credentials=redacted]"; }
    }

    record RenewableWorker(UUID targetId, long revision, long version, String url, String ca,
                           String runnerNamespace, String accountName, String accountUid, String token) {
        @Override public String toString() { return "RenewableWorker[targetId=" + targetId + ",credentials=redacted]"; }
    }

    record RenewableInspection(
            UUID targetId, String targetNamespace, String targetDeployment, long revision, long version,
            String url, String ca, String accountName, String accountUid, String accountNamespace,
            String token, Instant tokenExpiresAt, String renewalStatus, Instant nextRetryAt, int consecutiveFailures) {
        @Override public String toString() { return "RenewableInspection[targetId=" + targetId + ",credentials=redacted]"; }
    }

    record DirectInspectionVerifyMaterial(
            UUID targetId, String targetNamespace, String targetDeployment, long revision, long version,
            String url, String ca, String token) {
        @Override public String toString() { return "DirectInspectionVerifyMaterial[targetId=" + targetId + ",credentials=redacted]"; }
    }

    List<RenewableWorker> listRenewableWorkers() {
        if (!cipher.available()) return List.of();
        return database.query("""
                SELECT w.target_id, w.revision, w.version, w.kubernetes_url, w.kubernetes_ca, w.kubernetes_token,
                       w.runner_namespace, w.account_name, w.account_uid
                FROM worker_connection w
                JOIN registered_target t ON t.id = w.target_id
                WHERE t.archived_at IS NULL
                  AND w.legacy = FALSE
                  AND w.account_name IS NOT NULL
                  AND w.account_uid IS NOT NULL
                  AND w.runner_namespace IS NOT NULL
                ORDER BY w.target_id ASC
                """, (row, index) -> {
            UUID id = row.getObject("target_id", UUID.class);
            String token = openInspectionToken(row.getString("kubernetes_token"), id + ":execution");
            return new RenewableWorker(
                    id, row.getLong("revision"), row.getLong("version"),
                    row.getString("kubernetes_url"), row.getString("kubernetes_ca"),
                    row.getString("runner_namespace"), row.getString("account_name"),
                    row.getString("account_uid"), token);
        });
    }

    RenewableWorker findRenewableWorker(UUID targetId) {
        var target = targets.get(targetId);
        if (target.archivedAt() != null) return null;
        var stored = readWorker(targetId);
        if (stored == null) return null;
        var worker = stored.view;
        if (worker.legacy() || worker.accountName() == null || worker.accountUid() == null || worker.namespace() == null) {
            return null;
        }
        String token = cipher.available() ? openInspectionToken(stored.token, targetId + ":execution") : null;
        return new RenewableWorker(targetId, worker.revision(), worker.version(), worker.url(), worker.ca(),
                worker.namespace(), worker.accountName(), worker.accountUid(), token);
    }

    // ── Direct target inspection renewal storage methods ──

    List<RenewableInspection> listRenewableInspections() {
        if (!cipher.available()) return List.of();
        return database.query("""
                SELECT c.target_id, t.namespace, t.deployment, c.revision, c.version,
                       c.kubernetes_url, c.kubernetes_ca, c.kubernetes_token,
                       c.account_name, c.account_uid, c.account_namespace,
                       c.token_expires_at, c.renewal_status, c.next_retry_at, c.consecutive_failures
                FROM system_connection c
                JOIN registered_target t ON t.id = c.target_id
                WHERE t.archived_at IS NULL
                  AND c.auto_renewable = TRUE
                  AND c.account_name IS NOT NULL
                  AND c.account_uid IS NOT NULL
                  AND c.account_namespace IS NOT NULL
                ORDER BY c.target_id ASC
                """, (row, index) -> {
            UUID id = row.getObject("target_id", UUID.class);
            String token = openInspectionToken(row.getString("kubernetes_token"), id + ":kube");
            return new RenewableInspection(
                    id, row.getString("namespace"), row.getString("deployment"),
                    row.getLong("revision"), row.getLong("version"),
                    row.getString("kubernetes_url"), row.getString("kubernetes_ca"),
                    row.getString("account_name"), row.getString("account_uid"),
                    row.getString("account_namespace"), token,
                    toInstant(row.getObject("token_expires_at", OffsetDateTime.class)),
                    row.getString("renewal_status"),
                    toInstant(row.getObject("next_retry_at", OffsetDateTime.class)),
                    row.getInt("consecutive_failures"));
        });
    }

    RenewableInspection findRenewableInspection(UUID targetId) {
        var target = targets.get(targetId);
        if (target.archivedAt() != null) return null;
        Stored stored = read(targetId);
        if (stored == null || !stored.autoRenewable || stored.accountName == null
                || stored.accountUid == null || stored.accountNamespace == null) {
            return null;
        }
        String token = cipher.available() ? openInspectionToken(stored.kubeToken, targetId + ":kube") : null;
        return new RenewableInspection(
                targetId, target.namespace(), target.deployment(), stored.revision, stored.version,
                stored.kubeUrl, stored.kubeCa, stored.accountName, stored.accountUid, stored.accountNamespace,
                token, stored.tokenExpiresAt, stored.renewalStatus, stored.nextRetryAt, stored.consecutiveFailures);
    }

    DirectInspectionVerifyMaterial readDirectInspectionForVerify(UUID targetId) {
        var target = targets.get(targetId);
        if (target.archivedAt() != null) return null;
        Stored stored = read(targetId);
        if (stored == null || stored.kubeToken.isEmpty()) return null;
        String token = cipher.available() ? openInspectionToken(stored.kubeToken, targetId + ":kube") : null;
        return new DirectInspectionVerifyMaterial(targetId, target.namespace(), target.deployment(),
                stored.revision, stored.version, stored.kubeUrl, stored.kubeCa, token);
    }

    @Transactional
    boolean applyRenewedInspectionToken(
            UUID targetId, long expectedVersion, long expectedRevision, String url, String ca,
            String accountName, String accountUid, String accountNamespace,
            String newToken, Instant newExpiresAt, Instant renewedAt, String actor, String auditAction) {
        if (!cipher.available()) throw ConnectionProblem.unavailable();
        String sealed = cipher.seal(newToken, targetId + ":kube");
        int updated = database.update("""
                UPDATE system_connection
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
                WHERE target_id = ?
                  AND version = ?
                  AND revision = ?
                  AND auto_renewable = TRUE
                  AND kubernetes_url = ?
                  AND kubernetes_ca = ?
                  AND account_name = ?
                  AND account_uid = ?
                  AND account_namespace = ?
                """, sealed, toOffset(newExpiresAt), toOffset(renewedAt), toOffset(renewedAt),
                targetId, expectedVersion, expectedRevision, url, ca, accountName, accountUid, accountNamespace);
        if (updated != 1) return false;
        audit.record(actor, auditAction, targetId);
        return true;
    }

    @Transactional
    boolean recordInspectionRenewalStatus(
            UUID targetId, long expectedVersion, long expectedRevision,
            String status, String message, Instant attemptAt, Instant nextRetryAt, int consecutiveFailures,
            String actor, String auditAction, String auditOutcome) {
        int updated = database.update("""
                UPDATE system_connection
                SET renewal_status = ?,
                    renewal_message = ?,
                    last_renewal_attempt_at = ?,
                    next_retry_at = ?,
                    consecutive_failures = ?
                WHERE target_id = ? AND version = ? AND revision = ?
                """, status, truncate(message, 500), toOffset(attemptAt), toOffset(nextRetryAt),
                Math.max(0, consecutiveFailures), targetId, expectedVersion, expectedRevision);
        if (updated != 1) return false;
        if (auditAction != null && !auditAction.isBlank() && actor != null && !actor.isBlank()) {
            AuditLog.record(database, actor, auditAction, "TARGET", targetId, auditOutcome == null ? "FAILED" : auditOutcome);
        }
        return true;
    }

    @Transactional
    boolean enrollVerifiedInspection(
            UUID targetId, long expectedRevision, long expectedVersion, String url, String ca,
            InspectionCredentialVerifier.Identity identity, Instant tokenExpiresAt, String actor) {
        boolean renewable = identity.selfRenewable();
        String status = renewable ? "READY" : "PERMISSION_DENIED";
        String msg = renewable ? null
                : "Inspection identity verified, but the ServiceAccount lacks RBAC to renew its own token (resources: [serviceaccounts/token], resourceNames: ["
                        + identity.serviceAccountName() + "], verbs: [create] in namespace " + identity.accountNamespace() + ").";
        int updated = database.update("""
                UPDATE system_connection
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
                WHERE target_id = ? AND revision = ? AND version = ?
                  AND kubernetes_url = ? AND kubernetes_ca = ?
                """, identity.accountName(), identity.accountUid(), identity.accountNamespace(),
                renewable, toOffset(tokenExpiresAt), status, truncate(msg, 500),
                targetId, expectedRevision, expectedVersion, url, ca);
        if (updated != 1) return false;
        audit.record(actor, renewable ? "INSPECTION_CREDENTIAL_ENROLLED" : "INSPECTION_CREDENTIAL_VERIFIED", targetId);
        return true;
    }

    String targetNamespace(UUID targetId) {
        return targets.get(targetId).namespace();
    }

    @Transactional
    boolean applyRenewedToken(UUID targetId, long expectedVersion, long expectedRevision, String url, String ca,
                              String runnerNamespace, String accountName, String accountUid,
                              String newToken, String actor, String auditAction) {
        if (!cipher.available()) throw ConnectionProblem.unavailable();
        String sealed = cipher.seal(newToken, targetId + ":execution");
        int updated = database.update("""
                UPDATE worker_connection
                SET version = version + 1, kubernetes_token = ?
                WHERE target_id = ? AND version = ? AND revision = ? AND legacy = FALSE
                  AND kubernetes_url = ? AND kubernetes_ca = ? AND runner_namespace = ?
                  AND account_name = ? AND account_uid = ?
                """, sealed, targetId, expectedVersion, expectedRevision, url, ca, runnerNamespace, accountName, accountUid);
        if (updated != 1) return false;
        audit.record(actor, auditAction, targetId);
        return true;
    }

    /** Material for the execution client, which separately enforces an explicit revision-bound grant. */
    public KubernetesMaterial kubernetesMaterial(UUID id) {
        var stored = readWorker(id);
        if (stored == null) {
            return projects == null ? null : projects.readWorkerKubeForNamespace(targets.get(id).namespace());
        }
        var worker = stored.view;
        return new KubernetesMaterial(worker.revision(), worker.version(), worker.url(), worker.ca(),
                cipher.open(stored.token, id + (worker.legacy() ? ":kube" : ":execution")));
    }

    public KubernetesMaterial inspectionKubernetesMaterial(UUID id) {
        Stored stored = read(id);
        if (stored == null) {
            return projects == null ? null : projects.readInspectionKubeForNamespace(targets.get(id).namespace());
        }
        return inspectionMaterial(id, stored);
    }

    private KubernetesMaterial inspectionMaterial(UUID id, Stored stored) {
        return stored == null ? null : new KubernetesMaterial(stored.revision, stored.version, stored.kubeUrl, stored.kubeCa, cipher.open(stored.kubeToken, id + ":kube"));
    }

    private void certificate(String value) {
        validateCertificate(value);
    }

    static void validateCertificate(String value) {
        if (value == null || value.isBlank()) return;
        // CA fields are returned as public metadata; never accept private-key or kubeconfig material here.
        if (!value.strip().matches("(?s)(?:-----BEGIN CERTIFICATE-----\\s*[A-Za-z0-9+/=\\s]+-----END CERTIFICATE-----\\s*)+"))
            throw ConnectionProblem.invalid();
        try {
            if (CertificateFactory.getInstance("X.509").generateCertificates(new ByteArrayInputStream(value.getBytes(StandardCharsets.US_ASCII))).isEmpty())
                throw ConnectionProblem.invalid();
        } catch (CertificateException invalid) { throw ConnectionProblem.invalid(); }
    }

    static SharedPrometheusProxy parseSharedPrometheusProxy(String promUrl) {
        if (promUrl == null || promUrl.isBlank()) return null;
        try {
            String path = URI.create(promUrl.trim()).getPath();
            if (path == null) return null;
            var matcher = K8S_SERVICE_PROXY_PATH.matcher(path);
            if (!matcher.matches()) return null;
            return new SharedPrometheusProxy(matcher.group(1), matcher.group(2));
        } catch (IllegalArgumentException invalid) {
            return null;
        }
    }

    static Instant resolveInitialTokenExpiry(String rawToken, Instant declaredExpiry) {
        Instant jwtExp = JwtExpiry.extractExpiry(rawToken);
        if (jwtExp != null && declaredExpiry != null) {
            return jwtExp.isBefore(declaredExpiry) ? jwtExp : declaredExpiry;
        }
        return jwtExp != null ? jwtExp : declaredExpiry;
    }

    static void validatePrometheusAuthMode(String authMode, String kubeUrl, String promUrl) {
        if (!"SHARED_KUBERNETES".equals(authMode)) return;
        if (promUrl == null || promUrl.isBlank()) {
            throw new ConnectionProblem(400, "SHARED_PROMETHEUS_URL_REQUIRED",
                    "Enter a Kubernetes Service proxy Prometheus URL when using shared Kubernetes credentials.");
        }
        if (!origin(promUrl).equals(origin(kubeUrl))) {
            throw new ConnectionProblem(400, "SHARED_PROMETHEUS_ORIGIN_MISMATCH",
                    "Shared Kubernetes credential mode requires Prometheus to use the same Kubernetes API server origin.");
        }
        if (parseSharedPrometheusProxy(promUrl) == null) {
            throw new ConnectionProblem(400, "SHARED_PROMETHEUS_ORIGIN_MISMATCH",
                    "Shared Kubernetes credential mode requires an authorized Kubernetes Service proxy path (/api/v1/namespaces/<ns>/services/<svc>/proxy).");
        }
    }

    @Transactional
    public View save(UUID id, ConnectionInput input, String actor) {
        return save(id, input, null, actor);
    }

    @Transactional
    public View save(UUID id, ConnectionInput input, InspectionCredentialVerifier.Identity verifiedIdentity, String actor) {
        var target = lockTarget(id, input.targetRevision());
        if (!cipher.available()) throw ConnectionProblem.unavailable();
        String kubeUrl = input.kubernetesUrl();
        String kubeCa = input.kubernetesCa();
        String promUrl = input.prometheusUrl();
        String promCa = input.prometheusCa();
        String promAuthMode = input.normalizedPrometheusAuthMode();

        validateWorkerEndpoint(kubeUrl, kubeCa);
        if (!promUrl.isBlank()) policy.validate(promUrl, true);
        certificate(promCa);
        validatePrometheusAuthMode(promAuthMode, kubeUrl, promUrl);

        Stored previous = read(id);
        if ((previous == null ? 0 : previous.revision) != input.revision()) throw ConnectionProblem.conflict();
        if (previous != null && ((!origin(previous.kubeUrl).equals(origin(kubeUrl)) && input.kubernetesToken().isEmpty())
                || ("INDEPENDENT".equals(promAuthMode) && !promUrl.isBlank() && !previous.promToken.isEmpty()
                && !origin(previous.promUrl).equals(origin(promUrl)) && input.prometheusToken().isEmpty())))
            throw new ConnectionProblem(400, "REPLACEMENT_TOKEN_REQUIRED", "Enter a replacement token when changing an authenticated endpoint.");

        boolean kubeTokenProvided = !input.kubernetesToken().isEmpty();
        boolean kubeEndpointChanged = previous != null && (!previous.kubeUrl.equals(kubeUrl) || !previous.kubeCa.equals(kubeCa));
        String kubeToken = !kubeTokenProvided ? (previous == null ? "" : previous.kubeToken) : cipher.seal(input.kubernetesToken(), id + ":kube");
        if (kubeToken.isEmpty()) throw ConnectionProblem.invalid();

        String promToken;
        long nextPromVersion;
        if ("SHARED_KUBERNETES".equals(promAuthMode) || promUrl.isBlank()) {
            promToken = "";
            nextPromVersion = previous == null ? 1 : previous.promVersion;
        } else if (!input.prometheusToken().isEmpty()) {
            promToken = cipher.seal(input.prometheusToken(), id + ":prom");
            nextPromVersion = previous == null ? 1 : previous.promVersion + 1;
        } else {
            promToken = previous == null ? "" : previous.promToken;
            nextPromVersion = previous == null ? 1 : previous.promVersion;
        }

        long nextVersion = previous == null ? 1 : (kubeTokenProvided ? previous.version + 1 : previous.version);
        Instant declaredExpiry = input.parsedTokenExpiresAt();
        Instant tokenExpiresAt = kubeTokenProvided
                ? resolveInitialTokenExpiry(input.kubernetesToken(), declaredExpiry)
                : (previous == null ? null : previous.tokenExpiresAt);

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
            lastRenewedAt = previous != null && !kubeTokenProvided ? previous.lastRenewedAt : null;
        } else if (previous != null && !kubeTokenProvided && !kubeEndpointChanged) {
            accountName = previous.accountName;
            accountUid = previous.accountUid;
            accountNamespace = previous.accountNamespace;
            autoRenewable = previous.autoRenewable;
            renewalStatus = previous.renewalStatus;
            renewalMessage = previous.renewalMessage;
            lastRenewedAt = previous.lastRenewedAt;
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
                        INSERT INTO system_connection(
                            target_id, version, prometheus_version, prometheus_auth_mode,
                            kubernetes_url, kubernetes_ca, kubernetes_token,
                            prometheus_url, prometheus_ca, prometheus_token,
                            account_name, account_uid, account_namespace, auto_renewable,
                            token_expires_at, renewal_status, renewal_message, last_renewed_at,
                            next_retry_at, consecutive_failures)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)
                        """, id, nextVersion, nextPromVersion, promAuthMode,
                        kubeUrl, kubeCa, kubeToken, promUrl, promCa, promToken,
                        accountName, accountUid, accountNamespace, autoRenewable,
                        toOffset(tokenExpiresAt), renewalStatus, truncate(renewalMessage, 500), toOffset(lastRenewedAt));
            } catch (DuplicateKeyException conflict) { throw ConnectionProblem.conflict(); }
        } else {
            if (database.update("""
                    UPDATE system_connection
                    SET revision=revision+1, version=?, prometheus_version=?, prometheus_auth_mode=?,
                        kubernetes_url=?, kubernetes_ca=?, kubernetes_token=?,
                        prometheus_url=?, prometheus_ca=?, prometheus_token=?,
                        account_name=?, account_uid=?, account_namespace=?, auto_renewable=?,
                        token_expires_at=?, renewal_status=?, renewal_message=?, last_renewed_at=?,
                        next_retry_at=NULL, consecutive_failures=0, updated_at=CURRENT_TIMESTAMP
                    WHERE target_id=? AND revision=?
                    """, nextVersion, nextPromVersion, promAuthMode,
                    kubeUrl, kubeCa, kubeToken, promUrl, promCa, promToken,
                    accountName, accountUid, accountNamespace, autoRenewable,
                    toOffset(tokenExpiresAt), renewalStatus, truncate(renewalMessage, 500), toOffset(lastRenewedAt),
                    id, input.revision()) != 1) throw ConnectionProblem.conflict();
        }
        String monitorRef = promUrl.isBlank() ? null : id.toString();
        if (!id.toString().equals(target.credentialRef()) || !Objects.equals(monitorRef, target.monitoringRef())) {
            if (runs.hasActiveOrUnresolvedRun(id)) throw connectionInUse();
            targets.bindConnection(id, input.targetRevision(), monitorRef != null);
        }
        audit.record(actor, "CONNECTION_SAVED", id);
        return view(id);
    }

    /** Removes a target-level override so the service returns to inheriting its project connection. */
    @Transactional
    public View deleteConnection(UUID id, String actor) {
        var target = targets.get(id);
        database.queryForList("SELECT id FROM registered_target WHERE id=? FOR UPDATE", UUID.class, id);
        if (runs.hasActiveOrUnresolvedRun(id)) throw connectionInUse();
        int deleted = database.update("DELETE FROM system_connection WHERE target_id=?", id);
        if (deleted > 0) {
            if (target.credentialRef() != null || target.monitoringRef() != null) {
                targets.clearConnection(id, target.revision());
            }
            audit.record(actor, "CONNECTION_REMOVED", id);
        }
        return view(id);
    }

    String validateWorkerEndpoint(String url, String ca) {
        return validateClusterEndpoint(policy, url, ca);
    }

    static String validateClusterEndpoint(EndpointPolicy policy, String url, String ca) {
        var uri = policy.validate(url, true);
        if (uri.getPath() != null && !uri.getPath().isEmpty() && !"/".equals(uri.getPath())) throw ConnectionProblem.invalid();
        validateCertificate(ca);
        return origin(url);
    }

    @Transactional
    public View saveExecutionCredential(UUID id, ConnectionApi.ExecutionCredential input, String endpoint,
                                        WorkerCredentialVerifier.Identity identity, boolean boundVerification, String actor) {
        lockTarget(id, input.targetRevision());
        if (!cipher.available()) throw ConnectionProblem.unavailable();
        var stored = readWorker(id);
        var previous = stored == null ? null : stored.view;
        if ((previous == null ? 0 : previous.version()) != input.version()) throw ConnectionProblem.conflict();
        boolean renewal = renewable(previous, input, endpoint, identity);
        if ((!renewal || !boundVerification) && runs.hasActiveOrUnresolvedRun(id)) throw connectionInUse();
        String token = cipher.seal(input.token(), id + ":execution");
        if (previous == null) {
            database.update("""
                    INSERT INTO worker_connection(target_id,revision,version,kubernetes_url,kubernetes_ca,kubernetes_token,
                        account_name,account_uid,runner_namespace,legacy) VALUES (?,1,1,?,?,?,?,?,?,FALSE)
                    """, id, endpoint, input.ca(), token, identity.name(), identity.uid(), input.namespace());
        } else if (database.update("""
                UPDATE worker_connection SET revision=?,version=version+1,kubernetes_url=?,kubernetes_ca=?,kubernetes_token=?,
                    account_name=?,account_uid=?,runner_namespace=?,legacy=FALSE WHERE target_id=? AND version=?
                """, renewal ? previous.revision() : previous.revision() + 1, endpoint, input.ca(), token,
                identity.name(), identity.uid(), input.namespace(), id, input.version()) != 1) throw ConnectionProblem.conflict();
        audit.record(actor, renewal ? "EXECUTION_CREDENTIAL_RENEWED" : "EXECUTION_CREDENTIAL_SAVED", id);
        return view(id);
    }

    static boolean sameWorkerEndpoint(WorkerView previous, ConnectionApi.ExecutionCredential input, String endpoint) {
        return previous != null && previous.url().equals(endpoint) && previous.ca().equals(input.ca())
                && input.namespace().equals(previous.namespace()) && previous.accountUid() != null;
    }

    private boolean renewable(WorkerView previous, ConnectionApi.ExecutionCredential input, String endpoint,
                              WorkerCredentialVerifier.Identity identity) {
        return sameWorkerEndpoint(previous, input, endpoint) && previous.accountName().equals(identity.name())
                && previous.accountUid().equals(identity.uid());
    }

    void recordMigratedWorkerIdentity(UUID id, WorkerView worker, String namespace, WorkerCredentialVerifier.Identity identity) {
        database.update("""
                UPDATE worker_connection SET account_name=?,account_uid=?,runner_namespace=?
                WHERE target_id=? AND version=? AND legacy=TRUE AND account_uid IS NULL
                """, identity.name(), identity.uid(), namespace, id, worker.version());
    }

    private Target lockTarget(UUID id, long expectedRevision) {
        database.queryForList("SELECT id FROM registered_target WHERE id=? FOR UPDATE", UUID.class, id);
        var target = targets.get(id);
        if (target.archivedAt() != null || target.revision() != expectedRevision) throw ConnectionProblem.conflict();
        return target;
    }

    private ConnectionProblem connectionInUse() {
        return new ConnectionProblem(409, "CONNECTION_IN_USE",
                "During a run or unresolved cleanup, renew the same verified worker account and keep its endpoint and CA.");
    }

    static String origin(String value) {
        if (value == null || value.isBlank()) return "";
        return EndpointPolicy.origin(URI.create(value.trim()));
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
