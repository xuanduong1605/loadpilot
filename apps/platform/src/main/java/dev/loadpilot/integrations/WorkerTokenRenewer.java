package dev.loadpilot.integrations;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.integrations.WorkerCredentialVerifier.State;
import dev.loadpilot.integrations.k6.ExecutionClusterClients;
import io.kubernetes.client.openapi.ApiClient;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.InetAddress;
import java.net.Proxy;
import java.net.URI;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Function;
import javax.net.ssl.SSLException;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

/**
 * Self-renews verified worker ServiceAccount tokens via Kubernetes TokenRequest
 * (POST /api/v1/namespaces/{ns}/serviceaccounts/{sa}/token) over the allowlisted TLS endpoint.
 * Preserves worker connection revision so active runs and execution grants continue uninterrupted.
 */
@Service
public class WorkerTokenRenewer {
    public static final String SYSTEM_ACTOR = "system:worker-token-renewal";
    private static final int MAX_RESPONSE_BYTES = 64 * 1024;
    private static final int MIN_TOKEN_DURATION_SECONDS = 600;
    private static final int MAX_TOKEN_DURATION_SECONDS = 86_400;
    private static final int MIN_RENEW_BEFORE_SECONDS = 60;
    private static final int MAX_RENEW_BEFORE_SECONDS = 43_200;
    private static final MediaType JSON_MEDIA = MediaType.get("application/json");
    private static final Logger log = LoggerFactory.getLogger(WorkerTokenRenewer.class);

    public record Outcome(
            String state,
            String message,
            Instant tokenExpiresAt,
            Long revision,
            Long version,
            boolean renewed,
            boolean inherited) {}

    public record SweepSummary(int checked, int renewed, int skipped, int expired, int failed) {}

    private record MintedToken(String token, Instant expiresAt) {
        @Override public String toString() { return "MintedToken[credentials=redacted]"; }
    }

    private final ConnectionStore connections;
    private final ProjectStore projects;
    private final ExecutionClusterClients clusters;
    private final EndpointPolicy policy;
    private final WorkerCredentialVerifier verifier;
    private final SecretCipher cipher;
    private final ObjectMapper json;
    private final Clock clock;
    private final boolean autoRenewalEnabled;
    private final long renewBeforeExpirySeconds;
    private final long tokenDurationSeconds;
    private final AtomicBoolean sweepRunning = new AtomicBoolean(false);

    @Autowired
    public WorkerTokenRenewer(
            ConnectionStore connections,
            ProjectStore projects,
            ExecutionClusterClients clusters,
            EndpointPolicy policy,
            WorkerCredentialVerifier verifier,
            SecretCipher cipher,
            ObjectMapper json,
            @Value("${platform.execution.worker-token-renewal-enabled:false}") boolean autoRenewalEnabled,
            @Value("${platform.execution.worker-token-renewal-before-expiry-seconds:1800}") long renewBeforeExpirySeconds,
            @Value("${platform.execution.worker-token-renewal-duration-seconds:3600}") long tokenDurationSeconds) {
        this(connections, projects, clusters, policy, verifier, cipher, json, Clock.systemUTC(),
                autoRenewalEnabled, renewBeforeExpirySeconds, tokenDurationSeconds);
    }

    public WorkerTokenRenewer(
            ConnectionStore connections,
            ProjectStore projects,
            ExecutionClusterClients clusters,
            EndpointPolicy policy,
            WorkerCredentialVerifier verifier,
            SecretCipher cipher,
            ObjectMapper json,
            Clock clock,
            boolean autoRenewalEnabled,
            long renewBeforeExpirySeconds,
            long tokenDurationSeconds) {
        this.connections = connections;
        this.projects = projects;
        this.clusters = clusters;
        this.policy = policy;
        this.verifier = verifier;
        this.cipher = cipher;
        this.json = json;
        this.clock = clock;
        this.autoRenewalEnabled = autoRenewalEnabled;
        this.tokenDurationSeconds = clamp(tokenDurationSeconds, MIN_TOKEN_DURATION_SECONDS, MAX_TOKEN_DURATION_SECONDS);
        long boundedLead = clamp(renewBeforeExpirySeconds, MIN_RENEW_BEFORE_SECONDS, MAX_RENEW_BEFORE_SECONDS);
        this.renewBeforeExpirySeconds = Math.min(boundedLead, Math.max(MIN_RENEW_BEFORE_SECONDS, this.tokenDurationSeconds - 60));
    }

    public boolean isAutoRenewalEnabled() { return autoRenewalEnabled; }
    public long renewBeforeExpirySeconds() { return renewBeforeExpirySeconds; }
    public long tokenDurationSeconds() { return tokenDurationSeconds; }

    /** Renews all active direct and project worker tokens whose remaining lifetime is within the renewal window. */
    public SweepSummary renewDueTokens() {
        if (!cipher.available()) return new SweepSummary(0, 0, 0, 0, 0);
        if (!sweepRunning.compareAndSet(false, true)) return new SweepSummary(0, 0, 0, 0, 0);
        int checked = 0;
        int renewed = 0;
        int skipped = 0;
        int expired = 0;
        int failed = 0;
        try {
            for (var worker : connections.listRenewableWorkers()) {
                checked++;
                var status = evaluateAndRenewTarget(worker);
                switch (status) {
                    case RENEWED -> renewed++;
                    case SKIPPED -> skipped++;
                    case EXPIRED -> expired++;
                    case FAILED -> failed++;
                }
            }
            for (var worker : projects.listRenewableWorkers()) {
                checked++;
                var status = evaluateAndRenewProject(worker);
                switch (status) {
                    case RENEWED -> renewed++;
                    case SKIPPED -> skipped++;
                    case EXPIRED -> expired++;
                    case FAILED -> failed++;
                }
            }
            return new SweepSummary(checked, renewed, skipped, expired, failed);
        } finally {
            sweepRunning.set(false);
        }
    }

    /** Immediately requests and stores a fresh token for a target's direct or inherited project worker. */
    public Outcome renewTargetNow(UUID targetId, String actor) {
        if (!cipher.available()) {
            return new Outcome(State.CREDENTIAL_UNAVAILABLE.name(), State.CREDENTIAL_UNAVAILABLE.message(),
                    null, null, null, false, false);
        }
        var directView = connections.directWorkerView(targetId);
        if (directView != null) {
            if (directView.legacy()) {
                return new Outcome(State.SCOPE_DENIED.name(),
                        "Legacy worker credentials must be replaced with a scoped ServiceAccount token before self-renewal.",
                        null, directView.revision(), directView.version(), false, false);
            }
            var worker = connections.findRenewableWorker(targetId);
            if (worker == null) {
                return new Outcome(State.NOT_CONFIGURED.name(), State.NOT_CONFIGURED.message(),
                        null, null, null, false, false);
            }
            return renewTargetWorker(worker, safeActor(actor), "EXECUTION_CREDENTIAL_RENEWED");
        }
        String projectNamespace = connections.targetNamespace(targetId);
        var inherited = projects.findRenewableWorker(projectNamespace);
        if (inherited == null) {
            return new Outcome(State.NOT_CONFIGURED.name(), State.NOT_CONFIGURED.message(),
                    null, null, null, false, false);
        }
        Outcome projectOutcome = renewProjectWorker(inherited, safeActor(actor), "PROJECT_WORKER_RENEWED");
        return new Outcome(projectOutcome.state(), projectOutcome.message(), projectOutcome.tokenExpiresAt(),
                projectOutcome.revision(), projectOutcome.version(), projectOutcome.renewed(), true);
    }

    /** Immediately requests and stores a fresh token for a project's shared worker connection. */
    public Outcome renewProjectNow(String namespace, String actor) {
        if (!cipher.available()) {
            return new Outcome(State.CREDENTIAL_UNAVAILABLE.name(), State.CREDENTIAL_UNAVAILABLE.message(),
                    null, null, null, false, false);
        }
        var worker = projects.findRenewableWorker(namespace);
        if (worker == null) {
            return new Outcome(State.NOT_CONFIGURED.name(), State.NOT_CONFIGURED.message(),
                    null, null, null, false, false);
        }
        return renewProjectWorker(worker, safeActor(actor), "PROJECT_WORKER_RENEWED");
    }

    private record RenewalSpec(
            String label,
            String scopeLabel,
            long revision,
            long version,
            String url,
            String ca,
            String runnerNamespace,
            String accountName,
            String accountUid,
            String token,
            List<InetAddress> pinned,
            Function<String, Boolean> save) {
        @Override public String toString() { return "RenewalSpec[label=" + label + ",credentials=redacted]"; }
    }

    private enum TickStatus { RENEWED, SKIPPED, EXPIRED, FAILED }

    private TickStatus evaluateAndRenewTarget(ConnectionStore.RenewableWorker worker) {
        return evaluateAndRenew(targetSpec(worker, SYSTEM_ACTOR, "EXECUTION_CREDENTIAL_AUTO_RENEWED"));
    }

    private TickStatus evaluateAndRenewProject(ProjectStore.RenewableProjectWorker worker) {
        return evaluateAndRenew(projectSpec(worker, SYSTEM_ACTOR, "PROJECT_WORKER_AUTO_RENEWED"));
    }

    private TickStatus evaluateAndRenew(RenewalSpec spec) {
        TickStatus precheck = checkDue(spec.token(), spec.label());
        if (precheck != null) return precheck;
        try {
            Outcome outcome = executeRenewal(spec);
            if (outcome.renewed()) {
                log.info("Auto-renewed {} token for {} revision={} version={} expiresAt={}",
                        spec.scopeLabel(), spec.label(), outcome.revision(), outcome.version(), outcome.tokenExpiresAt());
                return TickStatus.RENEWED;
            }
            log.warn("{} token auto-renewal did not complete for {} state={} reason={}",
                    capitalize(spec.scopeLabel()), spec.label(), outcome.state(), outcome.message());
            return State.AUTHENTICATION_FAILED.name().equals(outcome.state()) ? TickStatus.EXPIRED : TickStatus.FAILED;
        } catch (RuntimeException failure) {
            log.warn("{} token auto-renewal failed unexpectedly for {} exception={}",
                    capitalize(spec.scopeLabel()), spec.label(), failure.getClass().getSimpleName());
            return TickStatus.FAILED;
        }
    }

    private TickStatus checkDue(String currentToken, String label) {
        if (currentToken == null || currentToken.isBlank()) {
            log.warn("Skipping worker token auto-renewal for {}: saved token could not be decrypted.", label);
            return TickStatus.FAILED;
        }
        Instant currentExpiry = JwtExpiry.extractExpiry(currentToken);
        if (currentExpiry == null) return TickStatus.SKIPPED;
        Instant now = clock.instant();
        if (!currentExpiry.isAfter(now)) {
            log.warn("Worker token for {} expired at {} UTC; paste a fresh bootstrap token to resume automatic renewal.",
                    label, currentExpiry);
            return TickStatus.EXPIRED;
        }
        if (currentExpiry.isAfter(now.plusSeconds(renewBeforeExpirySeconds))) {
            return TickStatus.SKIPPED;
        }
        return null;
    }

    private Outcome renewTargetWorker(ConnectionStore.RenewableWorker worker, String actor, String auditAction) {
        return executeRenewal(targetSpec(worker, actor, auditAction));
    }

    private Outcome renewProjectWorker(ProjectStore.RenewableProjectWorker worker, String actor, String auditAction) {
        return executeRenewal(projectSpec(worker, actor, auditAction));
    }

    private RenewalSpec targetSpec(ConnectionStore.RenewableWorker worker, String actor, String auditAction) {
        return new RenewalSpec(
                "target=" + worker.targetId(),
                "worker",
                worker.revision(),
                worker.version(),
                worker.url(),
                worker.ca(),
                worker.runnerNamespace(),
                worker.accountName(),
                worker.accountUid(),
                worker.token(),
                pinnedAddresses(worker.targetId(), worker.runnerNamespace()),
                newToken -> connections.applyRenewedToken(
                        worker.targetId(), worker.version(), worker.revision(),
                        worker.url(), worker.ca(), worker.runnerNamespace(),
                        worker.accountName(), worker.accountUid(),
                        newToken, actor, auditAction));
    }

    private RenewalSpec projectSpec(ProjectStore.RenewableProjectWorker worker, String actor, String auditAction) {
        return new RenewalSpec(
                "project=" + worker.namespace(),
                "project worker",
                worker.revision(),
                worker.version(),
                worker.url(),
                worker.ca(),
                worker.runnerNamespace(),
                worker.accountName(),
                worker.accountUid(),
                worker.token(),
                null,
                newToken -> projects.applyRenewedToken(
                        worker.namespace(), worker.version(), worker.revision(),
                        worker.url(), worker.ca(), worker.runnerNamespace(),
                        worker.accountName(), worker.accountUid(),
                        newToken, actor, auditAction));
    }

    private Outcome executeRenewal(RenewalSpec spec) {
        if (spec.token() == null || spec.token().isBlank()) {
            return new Outcome(State.CREDENTIAL_UNAVAILABLE.name(), State.CREDENTIAL_UNAVAILABLE.message(),
                    null, spec.revision(), spec.version(), false, false);
        }
        Instant currentExpiry = JwtExpiry.extractExpiry(spec.token());
        if (currentExpiry != null && !currentExpiry.isAfter(clock.instant())) {
            return new Outcome(State.AUTHENTICATION_FAILED.name(),
                    "The saved " + spec.scopeLabel() + " token expired at " + currentExpiry
                            + " UTC. Paste a fresh bootstrap token to resume renewal.",
                    currentExpiry, spec.revision(), spec.version(), false, false);
        }
        MintedToken minted;
        try {
            minted = requestFreshToken(spec.url(), spec.ca(), spec.token(),
                    spec.runnerNamespace(), spec.accountName(), spec.pinned());
            var identity = verifier.verify(spec.url(), spec.ca(), minted.token(), spec.runnerNamespace(), spec.pinned());
            if (!identity.name().equals(spec.accountName()) || !identity.uid().equals(spec.accountUid())) {
                return new Outcome(State.IDENTITY_MISMATCH.name(),
                        "The renewed token did not match the verified " + spec.scopeLabel() + " ServiceAccount identity.",
                        null, spec.revision(), spec.version(), false, false);
            }
        } catch (WorkerCredentialVerifier.Failure failure) {
            return new Outcome(failure.state().name(), failure.getMessage(),
                    currentExpiry, spec.revision(), spec.version(), false, false);
        }
        if (!Boolean.TRUE.equals(spec.save().apply(minted.token()))) {
            return new Outcome("CONFLICT",
                    "The " + spec.scopeLabel() + " connection was updated concurrently during token renewal. Retry if needed.",
                    currentExpiry, spec.revision(), spec.version(), false, false);
        }
        return new Outcome(State.READY.name(),
                capitalize(spec.scopeLabel()) + " ServiceAccount token renewed. Active runs and worker revision "
                        + spec.revision() + " remain uninterrupted.",
                minted.expiresAt(), spec.revision(), spec.version() + 1, true, false);
    }

    private static String capitalize(String value) {
        return value.isEmpty() ? value : Character.toUpperCase(value.charAt(0)) + value.substring(1);
    }

    private List<InetAddress> pinnedAddresses(UUID targetId, String runnerNamespace) {
        try {
            return clusters.workerCheckAddresses(clusters.binding(targetId, runnerNamespace));
        } catch (ExecutionClusterClients.Problem unavailable) {
            return null;
        }
    }

    private MintedToken requestFreshToken(String url, String ca, String currentToken,
                                          String runnerNamespace, String accountName, List<InetAddress> pinned) {
        String saName = extractServiceAccountName(runnerNamespace, accountName);
        if (saName == null) {
            throw new WorkerCredentialVerifier.Failure(State.IDENTITY_MISMATCH);
        }
        URI uri;
        List<InetAddress> addresses;
        try {
            uri = policy.validate(url, true);
            if (uri.getPath() != null && !uri.getPath().isEmpty() && !"/".equals(uri.getPath())) {
                throw ConnectionProblem.invalid();
            }
            String host = uri.getHost().replace("[", "").replace("]", "");
            addresses = pinned == null ? policy.resolve(host) : policy.check(pinned);
        } catch (ConnectionProblem denied) {
            throw new WorkerCredentialVerifier.Failure(State.SCOPE_DENIED);
        } catch (IOException unresolved) {
            throw new WorkerCredentialVerifier.Failure(State.UNREACHABLE);
        }

        String host = uri.getHost().replace("[", "").replace("]", "");
        int port = uri.getPort() < 0 ? 443 : uri.getPort();
        String base = url.replaceAll("/+$", "");
        String expectedPath = "/api/v1/namespaces/" + runnerNamespace + "/serviceaccounts/" + saName + "/token";

        ApiClient api = new ApiClient().setBasePath(base);
        OkHttpClient http = null;
        try {
            if (ca != null && !ca.isBlank()) {
                api.setSslCaCert(new ByteArrayInputStream(ca.getBytes(StandardCharsets.US_ASCII)));
            }
            http = api.getHttpClient().newBuilder()
                    .proxy(Proxy.NO_PROXY)
                    .followRedirects(false)
                    .followSslRedirects(false)
                    .retryOnConnectionFailure(false)
                    .connectTimeout(3, TimeUnit.SECONDS)
                    .readTimeout(5, TimeUnit.SECONDS)
                    .callTimeout(6, TimeUnit.SECONDS)
                    .dns(requested -> {
                        if (!host.equalsIgnoreCase(requested)) {
                            throw new UnknownHostException("Token renewal destination changed");
                        }
                        return addresses;
                    })
                    .addInterceptor(chain -> {
                        HttpUrl destination = chain.request().url();
                        if (!"POST".equals(chain.request().method())
                                || !"https".equals(destination.scheme())
                                || !host.equalsIgnoreCase(destination.host())
                                || port != destination.port()
                                || destination.query() != null
                                || !expectedPath.equals(destination.encodedPath())) {
                            throw new IOException("Token renewal request scope rejected");
                        }
                        Response response = chain.proceed(chain.request());
                        if (response.body() == null) return response;
                        try (ResponseBody body = response.body()) {
                            if (body.contentLength() > MAX_RESPONSE_BYTES) {
                                throw new ReadOnlyHttp.ResponseLimitException();
                            }
                            byte[] data = body.byteStream().readNBytes(MAX_RESPONSE_BYTES + 1);
                            if (data.length > MAX_RESPONSE_BYTES) {
                                throw new ReadOnlyHttp.ResponseLimitException();
                            }
                            return response.newBuilder().body(ResponseBody.create(data, body.contentType())).build();
                        }
                    })
                    .build();

            var payload = json.createObjectNode()
                    .put("apiVersion", "authentication.k8s.io/v1")
                    .put("kind", "TokenRequest");
            payload.putObject("spec").put("expirationSeconds", tokenDurationSeconds);

            Request request = new Request.Builder()
                    .url(base + expectedPath)
                    .header("Accept", "application/json")
                    .header("Authorization", "Bearer " + currentToken)
                    .post(RequestBody.create(payload.toString(), JSON_MEDIA))
                    .build();

            try (Response response = http.newCall(request).execute()) {
                int status = response.code();
                String bodyText = response.body() == null ? "" : response.body().string();
                if (status == 401) {
                    throw new WorkerCredentialVerifier.Failure(State.AUTHENTICATION_FAILED,
                            "The worker API rejected the current token during renewal. Save a fresh bootstrap token.");
                }
                if (status == 403) {
                    throw new WorkerCredentialVerifier.Failure(State.PERMISSION_DENIED,
                            "The worker ServiceAccount lacks Kubernetes RBAC to create tokens for itself ("
                                    + "resources: [serviceaccounts/token], resourceNames: [" + saName
                                    + "], verbs: [create] in namespace " + runnerNamespace + ").");
                }
                if (status == 429) throw new WorkerCredentialVerifier.Failure(State.BUSY);
                if (status >= 500) throw new WorkerCredentialVerifier.Failure(State.UNREACHABLE);
                if (status != 200 && status != 201) throw new WorkerCredentialVerifier.Failure(State.INVALID_RESPONSE);

                return parseTokenResponse(bodyText);
            }
        } catch (WorkerCredentialVerifier.Failure known) {
            throw known;
        } catch (SSLException tls) {
            throw new WorkerCredentialVerifier.Failure(State.TLS_FAILED);
        } catch (JsonProcessingException | ReadOnlyHttp.ResponseLimitException invalid) {
            throw new WorkerCredentialVerifier.Failure(State.INVALID_RESPONSE);
        } catch (IOException unreachable) {
            throw new WorkerCredentialVerifier.Failure(State.UNREACHABLE);
        } catch (RuntimeException tlsConfig) {
            throw new WorkerCredentialVerifier.Failure(State.TLS_FAILED);
        } finally {
            OkHttpClient toClose = http != null ? http : api.getHttpClient();
            if (toClose != null) {
                toClose.connectionPool().evictAll();
                toClose.dispatcher().executorService().shutdown();
            }
        }
    }

    private MintedToken parseTokenResponse(String bodyText) throws JsonProcessingException {
        JsonNode root = json.readTree(bodyText);
        if (root == null || !root.path("status").isObject()) {
            throw new WorkerCredentialVerifier.Failure(State.INVALID_RESPONSE);
        }
        JsonNode status = root.path("status");
        String token = status.path("token").asText("");
        if (token.isEmpty() || token.length() > 8192 || !token.matches("[A-Za-z0-9._~+/=\\-]+")) {
            throw new WorkerCredentialVerifier.Failure(State.INVALID_RESPONSE);
        }
        Instant expiresAt = JwtExpiry.extractExpiry(token);
        if (expiresAt == null) {
            String rawTimestamp = status.path("expirationTimestamp").asText("");
            if (!rawTimestamp.isBlank()) {
                try {
                    expiresAt = Instant.parse(rawTimestamp);
                } catch (DateTimeParseException ignored) {
                    expiresAt = null;
                }
            }
        }
        if (expiresAt == null || !expiresAt.isAfter(clock.instant())) {
            throw new WorkerCredentialVerifier.Failure(State.INVALID_RESPONSE);
        }
        return new MintedToken(token, expiresAt);
    }

    static String extractServiceAccountName(String runnerNamespace, String accountName) {
        if (runnerNamespace == null || accountName == null) return null;
        if (!runnerNamespace.matches("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")) return null;
        String prefix = "system:serviceaccount:" + runnerNamespace + ":";
        if (!accountName.startsWith(prefix)) return null;
        String saName = accountName.substring(prefix.length());
        return saName.matches("[a-z0-9][a-z0-9.-]{0,252}") ? saName : null;
    }

    private static String safeActor(String actor) {
        return actor == null || actor.isBlank() ? SYSTEM_ACTOR : actor;
    }

    private static long clamp(long value, long min, long max) {
        return Math.max(min, Math.min(max, value));
    }
}
