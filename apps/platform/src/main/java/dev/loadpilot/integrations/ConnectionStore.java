package dev.loadpilot.integrations;

import com.fasterxml.jackson.annotation.JsonInclude;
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
import java.util.List;
import java.util.Objects;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ConnectionStore {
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
    public record View(long revision, String kubernetesUrl, String kubernetesCa, boolean hasKubernetesToken,
                       String prometheusUrl, String prometheusCa, boolean hasPrometheusToken, Instant updatedAt,
                       WorkerView worker, boolean inherited,
                       @JsonInclude(JsonInclude.Include.NON_NULL) Instant kubernetesTokenExpiresAt,
                       @JsonInclude(JsonInclude.Include.NON_NULL) Boolean kubernetesTokenExpiringSoon,
                       @JsonInclude(JsonInclude.Include.NON_NULL) Instant prometheusTokenExpiresAt,
                       @JsonInclude(JsonInclude.Include.NON_NULL) Boolean prometheusTokenExpiringSoon) {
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
    public record Material(long revision, String kubernetesUrl, String kubernetesCa, String kubernetesToken,
                           String prometheusUrl, String prometheusCa, String prometheusToken,
                           boolean kubernetesUnavailable, boolean prometheusUnavailable) {
        public Material(long revision, String kubernetesUrl, String kubernetesCa, String kubernetesToken,
                        String prometheusUrl, String prometheusCa, String prometheusToken) {
            this(revision,kubernetesUrl,kubernetesCa,kubernetesToken,prometheusUrl,prometheusCa,prometheusToken,false,false);
        }
        @Override public String toString() { return "ConnectionMaterial[credentials=redacted]"; }
    }
    private record Stored(long revision, String kubeUrl, String kubeCa, String kubeToken,
                          String promUrl, String promCa, String promToken, Instant updated) {
        View view(WorkerView worker) { return new View(revision, kubeUrl, kubeCa, !kubeToken.isEmpty(), promUrl, promCa, !promToken.isEmpty(), updated, worker); }
    }
    private record WorkerStored(WorkerView view, String token) {}
    private Stored read(UUID id) {
        return database.query("SELECT * FROM system_connection WHERE target_id=?", (row, index) -> new Stored(
                row.getLong("revision"), row.getString("kubernetes_url"), row.getString("kubernetes_ca"), row.getString("kubernetes_token"),
                row.getString("prometheus_url"), row.getString("prometheus_ca"), row.getString("prometheus_token"),
                row.getObject("updated_at", OffsetDateTime.class).toInstant()), id).stream().findFirst().orElse(null);
    }
    public View view(UUID id) {
        var target = targets.get(id);
        Stored stored = read(id);
        var execution = readWorker(id);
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
            Instant workerExp = cipher.available() && projects != null
                    ? projects.readWorkerTokenExpiryForNamespace(target.namespace())
                    : null;
            worker = new WorkerView(pw.revision(), pw.version(), pw.url(), pw.ca(),
                    pw.namespace(), pw.accountName(), pw.accountUid(), pw.legacy(), true,
                    workerExp, workerExp != null ? !workerExp.isAfter(soon) : null);
        }
        if (stored == null) {
            if (projectView != null && projectView.hasKubernetesToken()) {
                Instant kubeExp = null;
                Instant promExp = null;
                if (cipher.available() && projects != null) {
                    var mat = projects.readMaterialForNamespace(target.namespace());
                    if (mat != null) {
                        kubeExp = JwtExpiry.extractExpiry(mat.kubernetesToken());
                        promExp = JwtExpiry.extractExpiry(mat.prometheusToken());
                    }
                }
                return new View(projectView.revision(), projectView.kubernetesUrl(), projectView.kubernetesCa(),
                        projectView.hasKubernetesToken(), projectView.prometheusUrl(), projectView.prometheusCa(),
                        projectView.hasPrometheusToken(), projectView.updatedAt(), worker, true,
                        kubeExp, kubeExp != null ? !kubeExp.isAfter(soon) : null,
                        promExp, promExp != null ? !promExp.isAfter(soon) : null);
            }
            return new View(0, "", "", false, "", "", false, null, worker, false);
        }
        Instant kubeExp = cipher.available() ? JwtExpiry.extractExpiry(openInspectionToken(stored.kubeToken, id + ":kube")) : null;
        Instant promExp = cipher.available() ? JwtExpiry.extractExpiry(openInspectionToken(stored.promToken, id + ":prom")) : null;
        return new View(stored.revision, stored.kubeUrl, stored.kubeCa, !stored.kubeToken.isEmpty(),
                stored.promUrl, stored.promCa, !stored.promToken.isEmpty(), stored.updated, worker, false,
                kubeExp, kubeExp != null ? !kubeExp.isAfter(soon) : null,
                promExp, promExp != null ? !promExp.isAfter(soon) : null);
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
    public Material material(UUID id) {
        Stored stored = read(id);
        if (stored == null) {
            return projects == null ? null : projects.readMaterialForNamespace(targets.get(id).namespace());
        }
        String kube = openInspectionToken(stored.kubeToken, id + ":kube");
        String prom = openInspectionToken(stored.promToken, id + ":prom");
        return new Material(stored.revision, stored.kubeUrl, stored.kubeCa, kube, stored.promUrl, stored.promCa, prom,
                kube == null, prom == null);
    }
    private String openInspectionToken(String sealed, String scope) {
        try { return sealed.isEmpty() ? "" : cipher.open(sealed, scope); }
        catch (ConnectionProblem unavailable) { return null; }
    }
    public record KubernetesMaterial(long revision,String url,String ca,String token) {
        @Override public String toString() { return "KubernetesMaterial[credentials=redacted]"; }
    }
    record RenewableWorker(UUID targetId, long revision, long version, String url, String ca,
                           String runnerNamespace, String accountName, String accountUid, String token) {
        @Override public String toString() { return "RenewableWorker[targetId=" + targetId + ",credentials=redacted]"; }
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
        return new KubernetesMaterial(worker.revision(), worker.url(), worker.ca(),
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
        return stored==null?null:new KubernetesMaterial(stored.revision,stored.kubeUrl,stored.kubeCa,cipher.open(stored.kubeToken,id+":kube"));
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
    @Transactional
    public View save(UUID id, ConnectionInput input, String actor) {
        var target = lockTarget(id, input.targetRevision());
        if (!cipher.available()) throw ConnectionProblem.unavailable();
        validateWorkerEndpoint(input.kubernetesUrl(), input.kubernetesCa());
        if (!input.prometheusUrl().isBlank()) policy.validate(input.prometheusUrl(), true);
        certificate(input.prometheusCa());
        Stored previous = read(id);
        if ((previous == null ? 0 : previous.revision) != input.revision()) throw ConnectionProblem.conflict();
        if (previous != null && ((!origin(previous.kubeUrl).equals(origin(input.kubernetesUrl())) && input.kubernetesToken().isEmpty())
                || (!input.prometheusUrl().isBlank() && !previous.promToken.isEmpty()
                && !origin(previous.promUrl).equals(origin(input.prometheusUrl())) && input.prometheusToken().isEmpty())))
            throw new ConnectionProblem(400,"REPLACEMENT_TOKEN_REQUIRED","Enter a replacement token when changing an authenticated endpoint.");
        String kubeToken = input.kubernetesToken().isEmpty() ? previous == null ? "" : previous.kubeToken : cipher.seal(input.kubernetesToken(), id + ":kube");
        if (kubeToken.isEmpty()) throw ConnectionProblem.invalid();
        String promToken = input.prometheusUrl().isBlank() ? "" : input.prometheusToken().isEmpty()
                ? previous == null ? "" : previous.promToken : cipher.seal(input.prometheusToken(), id + ":prom");
        if (previous == null) {
            try {
                database.update("INSERT INTO system_connection(target_id,kubernetes_url,kubernetes_ca,kubernetes_token,prometheus_url,prometheus_ca,prometheus_token) VALUES (?,?,?,?,?,?,?)",
                        id, input.kubernetesUrl(), input.kubernetesCa(), kubeToken, input.prometheusUrl(), input.prometheusCa(), promToken);
            } catch (DuplicateKeyException conflict) { throw ConnectionProblem.conflict(); }
        } else {
            if (database.update("""
                    UPDATE system_connection SET revision=revision+1,kubernetes_url=?,kubernetes_ca=?,kubernetes_token=?,
                        prometheus_url=?,prometheus_ca=?,prometheus_token=?,updated_at=CURRENT_TIMESTAMP
                    WHERE target_id=? AND revision=?
                    """, input.kubernetesUrl(), input.kubernetesCa(), kubeToken,
                    input.prometheusUrl(), input.prometheusCa(), promToken, id, input.revision()) != 1) throw ConnectionProblem.conflict();
        }
        String monitorRef = input.prometheusUrl().isBlank() ? null : id.toString();
        if (!id.toString().equals(target.credentialRef()) || !Objects.equals(monitorRef, target.monitoringRef())) {
            if (runs.hasActiveOrUnresolvedRun(id)) throw connectionInUse();
            targets.bindConnection(id, input.targetRevision(), monitorRef != null);
        }
        audit.record(actor, "CONNECTION_SAVED", id);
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
        var uri = URI.create(value.trim());
        return uri.getScheme() + "://" + uri.getRawAuthority();
    }
}
