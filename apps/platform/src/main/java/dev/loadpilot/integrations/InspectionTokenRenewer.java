package dev.loadpilot.integrations;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.integrations.InspectionCredentialVerifier.State;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

/**
 * Self-renews verified read-only Kubernetes inspection ServiceAccount tokens via TokenRequest
 * (POST /api/v1/namespaces/{ns}/serviceaccounts/{sa}/token) over allowlisted TLS endpoints.
 * Keeps inspection credentials, versions, and lifecycle strictly independent from k6 execution workers,
 * preserving connection revision so active monitoring and resource-aware runs continue uninterrupted.
 */
@Service
public class InspectionTokenRenewer {
    public static final String SYSTEM_ACTOR = "system:inspection-token-renewal";
    private static final int MIN_TOKEN_DURATION_SECONDS = 300;
    private static final int MAX_TOKEN_DURATION_SECONDS = 86_400;
    private static final int MIN_RENEW_BEFORE_SECONDS = 30;
    private static final int MAX_RENEW_BEFORE_SECONDS = 43_200;
    private static final Logger log = LoggerFactory.getLogger(InspectionTokenRenewer.class);

    public record Outcome(
            String state,
            String renewalStatus,
            String message,
            Instant tokenExpiresAt,
            Long revision,
            Long version,
            boolean renewed,
            boolean inherited,
            boolean autoRenewable,
            String accountName,
            String accountUid) {}

    public record SweepSummary(
            int checked,
            int renewed,
            int skipped,
            int reconnecting,
            int actionRequired,
            int failed) {}

    @FunctionalInterface
    private interface SaveRenewed {
        boolean save(String newToken, Instant newExpiresAt, Instant renewedAt);
    }

    @FunctionalInterface
    private interface RecordFailure {
        boolean record(String renewalStatus, String message, Instant attemptAt,
                       Instant nextRetryAt, int consecutiveFailures, String auditAction, String auditOutcome);
    }

    private record InspectionRenewalSpec(
            String lockKey,
            String label,
            String scopeLabel,
            String targetNamespace,
            String targetDeployment,
            long revision,
            long version,
            String url,
            String ca,
            String accountName,
            String accountUid,
            String accountNamespace,
            String token,
            Instant tokenExpiresAt,
            String currentRenewalStatus,
            Instant nextRetryAt,
            int consecutiveFailures,
            SaveRenewed save,
            RecordFailure recordFailure) {
        @Override public String toString() { return "InspectionRenewalSpec[label=" + label + ",credentials=redacted]"; }
    }

    private final ConnectionStore connections;
    private final ProjectStore projects;
    private final EndpointPolicy policy;
    private final InspectionCredentialVerifier verifier;
    private final SecretCipher cipher;
    private final ObjectMapper json;
    private final Clock clock;
    private final boolean autoRenewalEnabled;
    private final long renewBeforeExpirySeconds;
    private final long tokenDurationSeconds;
    private final AtomicBoolean sweepRunning = new AtomicBoolean(false);
    private final Set<String> activeKeys = ConcurrentHashMap.newKeySet();

    @Autowired
    public InspectionTokenRenewer(
            ConnectionStore connections,
            ProjectStore projects,
            EndpointPolicy policy,
            InspectionCredentialVerifier verifier,
            SecretCipher cipher,
            ObjectMapper json,
            @Value("${platform.connections.inspection-token-renewal-enabled:true}") boolean autoRenewalEnabled,
            @Value("${platform.connections.inspection-token-renewal-before-expiry-seconds:1800}") long renewBeforeExpirySeconds,
            @Value("${platform.connections.inspection-token-renewal-duration-seconds:3600}") long tokenDurationSeconds) {
        this(connections, projects, policy, verifier, cipher, json, Clock.systemUTC(),
                autoRenewalEnabled, renewBeforeExpirySeconds, tokenDurationSeconds);
    }

    public InspectionTokenRenewer(
            ConnectionStore connections,
            ProjectStore projects,
            EndpointPolicy policy,
            InspectionCredentialVerifier verifier,
            SecretCipher cipher,
            ObjectMapper json,
            Clock clock,
            boolean autoRenewalEnabled,
            long renewBeforeExpirySeconds,
            long tokenDurationSeconds) {
        this.connections = connections;
        this.projects = projects;
        this.policy = policy;
        this.verifier = verifier;
        this.cipher = cipher;
        this.json = json;
        this.clock = clock;
        this.autoRenewalEnabled = autoRenewalEnabled;
        this.tokenDurationSeconds = clamp(tokenDurationSeconds, MIN_TOKEN_DURATION_SECONDS, MAX_TOKEN_DURATION_SECONDS);
        long boundedLead = clamp(renewBeforeExpirySeconds, MIN_RENEW_BEFORE_SECONDS, MAX_RENEW_BEFORE_SECONDS);
        this.renewBeforeExpirySeconds = Math.min(boundedLead, Math.max(MIN_RENEW_BEFORE_SECONDS, this.tokenDurationSeconds - 30));
    }

    public boolean isAutoRenewalEnabled() { return autoRenewalEnabled; }
    public long renewBeforeExpirySeconds() { return renewBeforeExpirySeconds; }
    public long tokenDurationSeconds() { return tokenDurationSeconds; }

    public boolean isRenewingProject(String namespace) {
        return namespace != null && activeKeys.contains("project:" + namespace.trim().toLowerCase());
    }

    public boolean isRenewingTarget(UUID targetId) {
        return targetId != null && activeKeys.contains("target:" + targetId);
    }

    /** Sweeps all enrolled project and target inspection connections due for renewal. */
    public SweepSummary renewDueTokens() {
        if (!cipher.available()) return new SweepSummary(0, 0, 0, 0, 0, 0);
        if (!sweepRunning.compareAndSet(false, true)) return new SweepSummary(0, 0, 0, 0, 0, 0);
        int checked = 0;
        int renewed = 0;
        int skipped = 0;
        int reconnecting = 0;
        int actionRequired = 0;
        int failed = 0;
        try {
            for (var proj : projects.listRenewableInspections()) {
                checked++;
                var tick = evaluateAndRenew(projectSpec(proj, SYSTEM_ACTOR, "PROJECT_INSPECTION_AUTO_RENEWED"));
                switch (tick) {
                    case RENEWED -> renewed++;
                    case SKIPPED -> skipped++;
                    case RECONNECTING -> reconnecting++;
                    case ACTION_REQUIRED -> actionRequired++;
                    case FAILED -> failed++;
                }
            }
            for (var target : connections.listRenewableInspections()) {
                checked++;
                var tick = evaluateAndRenew(targetSpec(target, SYSTEM_ACTOR, "INSPECTION_CREDENTIAL_AUTO_RENEWED"));
                switch (tick) {
                    case RENEWED -> renewed++;
                    case SKIPPED -> skipped++;
                    case RECONNECTING -> reconnecting++;
                    case ACTION_REQUIRED -> actionRequired++;
                    case FAILED -> failed++;
                }
            }
            return new SweepSummary(checked, renewed, skipped, reconnecting, actionRequired, failed);
        } finally {
            sweepRunning.set(false);
        }
    }

    /** Immediately renews a project's shared inspection credential through the concurrency-safe path. */
    public Outcome renewProjectNow(String namespace, String actor) {
        if (!cipher.available()) {
            return errorOutcome(State.CREDENTIAL_UNAVAILABLE.name(), "ACTION_REQUIRED",
                    State.CREDENTIAL_UNAVAILABLE.message(), null, null, null, false, false, null, null);
        }
        var inspection = projects.findRenewableInspection(namespace);
        if (inspection == null) {
            var existing = projects.readInspectionForVerify(namespace);
            if (existing != null) {
                return errorOutcome(State.RENEWAL_PERMISSION_DENIED.name(), "NOT_ENROLLED",
                        "Verify and enroll this project inspection connection before triggering automatic renewal.",
                        JwtExpiry.extractExpiry(existing.token()), existing.revision(), existing.version(),
                        false, false, null, null);
            }
            return errorOutcome(State.NOT_CONFIGURED.name(), "NOT_ENROLLED",
                    State.NOT_CONFIGURED.message(), null, null, null, false, false, null, null);
        }
        return executeRenewal(projectSpec(inspection, safeActor(actor), "PROJECT_INSPECTION_RENEWED"), false);
    }

    /** Immediately renews a target's direct or inherited project inspection credential. */
    public Outcome renewTargetNow(UUID targetId, String actor) {
        if (!cipher.available()) {
            return errorOutcome(State.CREDENTIAL_UNAVAILABLE.name(), "ACTION_REQUIRED",
                    State.CREDENTIAL_UNAVAILABLE.message(), null, null, null, false, false, null, null);
        }
        if (connections.hasDirectConnection(targetId)) {
            var direct = connections.findRenewableInspection(targetId);
            if (direct == null) {
                var existing = connections.readDirectInspectionForVerify(targetId);
                return errorOutcome(State.RENEWAL_PERMISSION_DENIED.name(), "NOT_ENROLLED",
                        "Verify and enroll this service's inspection connection before triggering automatic renewal.",
                        existing == null ? null : JwtExpiry.extractExpiry(existing.token()),
                        existing == null ? null : existing.revision(),
                        existing == null ? null : existing.version(),
                        false, false, null, null);
            }
            return executeRenewal(targetSpec(direct, safeActor(actor), "INSPECTION_CREDENTIAL_RENEWED"), false);
        }
        String ns = connections.targetNamespace(targetId);
        Outcome projectOutcome = renewProjectNow(ns, actor);
        return new Outcome(
                projectOutcome.state(), projectOutcome.renewalStatus(), projectOutcome.message(),
                projectOutcome.tokenExpiresAt(), projectOutcome.revision(), projectOutcome.version(),
                projectOutcome.renewed(), true, projectOutcome.autoRenewable(),
                projectOutcome.accountName(), projectOutcome.accountUid());
    }

    /** Verifies a saved project inspection connection and enrolls automatic renewal if RBAC permits it (B06). */
    public Outcome verifyAndEnrollProject(String namespace, String actor) {
        if (!cipher.available()) {
            return errorOutcome(State.CREDENTIAL_UNAVAILABLE.name(), "ACTION_REQUIRED",
                    State.CREDENTIAL_UNAVAILABLE.message(), null, null, null, false, false, null, null);
        }
        var material = projects.readInspectionForVerify(namespace);
        if (material == null) {
            return errorOutcome(State.NOT_CONFIGURED.name(), "NOT_ENROLLED",
                    State.NOT_CONFIGURED.message(), null, null, null, false, false, null, null);
        }
        if (material.token() == null || material.token().isBlank()) {
            return errorOutcome(State.CREDENTIAL_UNAVAILABLE.name(), "ACTION_REQUIRED",
                    State.CREDENTIAL_UNAVAILABLE.message(), null, material.revision(), material.version(),
                    false, false, null, null);
        }
        Instant tokenExp = JwtExpiry.extractExpiry(material.token());
        if (tokenExp != null && !tokenExp.isAfter(clock.instant())) {
            return errorOutcome(State.AUTHENTICATION_FAILED.name(), "ACTION_REQUIRED",
                    "The saved inspection token expired at " + tokenExp + " UTC. Save a fresh bootstrap token to enable automatic renewal.",
                    tokenExp, material.revision(), material.version(), false, false, null, null);
        }
        InspectionCredentialVerifier.Identity identity;
        try {
            identity = verifier.verify(material.url(), material.ca(), material.token(), material.namespace(), null);
        } catch (InspectionCredentialVerifier.Failure failure) {
            String status = mapVerifierFailureStatus(failure.state());
            return errorOutcome(failure.state().name(), status, failure.getMessage(),
                    tokenExp, material.revision(), material.version(), false, false, null, null);
        }
        boolean enrolled = projects.enrollVerifiedInspection(
                material.namespace(), material.revision(), material.version(),
                material.url(), material.ca(), identity, tokenExp, safeActor(actor));
        if (!enrolled) {
            return errorOutcome("CONFLICT", "NOT_ENROLLED",
                    "The project connection was modified concurrently. Retry verification.",
                    tokenExp, material.revision(), material.version(), false, false, null, null);
        }
        if (!identity.selfRenewable()) {
            return new Outcome(
                    State.RENEWAL_PERMISSION_DENIED.name(),
                    "PERMISSION_DENIED",
                    "Read-only inspection verified as " + identity.accountName()
                            + ", but Kubernetes RBAC lacks serviceaccounts/token create on "
                            + identity.serviceAccountName() + " in namespace " + identity.accountNamespace()
                            + ". Add self-renewal RBAC and verify again to enable automatic renewal.",
                    tokenExp, material.revision(), material.version(), false, false, false,
                    identity.accountName(), identity.accountUid());
        }
        return new Outcome(
                State.READY.name(),
                "READY",
                "Verified " + identity.accountName() + " and enabled automatic inspection token renewal.",
                tokenExp, material.revision(), material.version(), false, false, true,
                identity.accountName(), identity.accountUid());
    }

    /** Verifies a target's direct or inherited inspection connection and enrolls automatic renewal if eligible. */
    public Outcome verifyAndEnrollTarget(UUID targetId, String actor) {
        if (!cipher.available()) {
            return errorOutcome(State.CREDENTIAL_UNAVAILABLE.name(), "ACTION_REQUIRED",
                    State.CREDENTIAL_UNAVAILABLE.message(), null, null, null, false, false, null, null);
        }
        if (!connections.hasDirectConnection(targetId)) {
            String ns = connections.targetNamespace(targetId);
            Outcome projectOutcome = verifyAndEnrollProject(ns, actor);
            return new Outcome(
                    projectOutcome.state(), projectOutcome.renewalStatus(), projectOutcome.message(),
                    projectOutcome.tokenExpiresAt(), projectOutcome.revision(), projectOutcome.version(),
                    projectOutcome.renewed(), true, projectOutcome.autoRenewable(),
                    projectOutcome.accountName(), projectOutcome.accountUid());
        }
        var material = connections.readDirectInspectionForVerify(targetId);
        if (material == null) {
            return errorOutcome(State.NOT_CONFIGURED.name(), "NOT_ENROLLED",
                    State.NOT_CONFIGURED.message(), null, null, null, false, false, null, null);
        }
        if (material.token() == null || material.token().isBlank()) {
            return errorOutcome(State.CREDENTIAL_UNAVAILABLE.name(), "ACTION_REQUIRED",
                    State.CREDENTIAL_UNAVAILABLE.message(), null, material.revision(), material.version(),
                    false, false, null, null);
        }
        Instant tokenExp = JwtExpiry.extractExpiry(material.token());
        if (tokenExp != null && !tokenExp.isAfter(clock.instant())) {
            return errorOutcome(State.AUTHENTICATION_FAILED.name(), "ACTION_REQUIRED",
                    "The saved inspection token expired at " + tokenExp + " UTC. Save a fresh bootstrap token to enable automatic renewal.",
                    tokenExp, material.revision(), material.version(), false, false, null, null);
        }
        InspectionCredentialVerifier.Identity identity;
        try {
            identity = verifier.verify(material.url(), material.ca(), material.token(),
                    material.targetNamespace(), material.targetDeployment());
        } catch (InspectionCredentialVerifier.Failure failure) {
            String status = mapVerifierFailureStatus(failure.state());
            return errorOutcome(failure.state().name(), status, failure.getMessage(),
                    tokenExp, material.revision(), material.version(), false, false, null, null);
        }
        boolean enrolled = connections.enrollVerifiedInspection(
                targetId, material.revision(), material.version(),
                material.url(), material.ca(), identity, tokenExp, safeActor(actor));
        if (!enrolled) {
            return errorOutcome("CONFLICT", "NOT_ENROLLED",
                    "The service connection was modified concurrently. Retry verification.",
                    tokenExp, material.revision(), material.version(), false, false, null, null);
        }
        if (!identity.selfRenewable()) {
            return new Outcome(
                    State.RENEWAL_PERMISSION_DENIED.name(),
                    "PERMISSION_DENIED",
                    "Read-only inspection verified as " + identity.accountName()
                            + ", but Kubernetes RBAC lacks serviceaccounts/token create on "
                            + identity.serviceAccountName() + " in namespace " + identity.accountNamespace() + ".",
                    tokenExp, material.revision(), material.version(), false, false, false,
                    identity.accountName(), identity.accountUid());
        }
        return new Outcome(
                State.READY.name(),
                "READY",
                "Verified " + identity.accountName() + " and enabled automatic inspection token renewal.",
                tokenExp, material.revision(), material.version(), false, false, true,
                identity.accountName(), identity.accountUid());
    }

    private enum TickResult { RENEWED, SKIPPED, RECONNECTING, ACTION_REQUIRED, FAILED }

    private TickResult evaluateAndRenew(InspectionRenewalSpec spec) {
        Instant now = clock.instant();
        if ("ACTION_REQUIRED".equals(spec.currentRenewalStatus())) {
            return TickResult.ACTION_REQUIRED;
        }
        if (spec.nextRetryAt() != null && spec.nextRetryAt().isAfter(now)) {
            return TickResult.SKIPPED;
        }
        if (spec.token() == null || spec.token().isBlank()) {
            spec.recordFailure().record("ACTION_REQUIRED", State.CREDENTIAL_UNAVAILABLE.message(),
                    now, null, spec.consecutiveFailures() + 1, "INSPECTION_RENEWAL_FAILED", "FAILED");
            return TickResult.FAILED;
        }
        Instant currentExpiry = effectiveExpiry(spec);
        if (currentExpiry == null) return TickResult.SKIPPED;
        if (!currentExpiry.isAfter(now)) {
            if (!"ACTION_REQUIRED".equals(spec.currentRenewalStatus())) {
                String msg = "The saved " + spec.scopeLabel() + " token expired at " + currentExpiry
                        + " UTC. Re-authorize with a fresh bootstrap token to resume automatic renewal.";
                spec.recordFailure().record("ACTION_REQUIRED", msg, now, null,
                        spec.consecutiveFailures() + 1, "INSPECTION_TOKEN_EXPIRED", "DENIED");
                log.warn("Inspection token for {} expired at {} UTC; operator re-authorization required.",
                        spec.label(), currentExpiry);
            }
            return TickResult.ACTION_REQUIRED;
        }
        if (currentExpiry.isAfter(now.plusSeconds(renewBeforeExpirySeconds))) {
            return TickResult.SKIPPED;
        }
        try {
            Outcome outcome = executeRenewal(spec, true);
            if (outcome.renewed()) {
                log.info("Auto-renewed {} token for {} revision={} version={} expiresAt={}",
                        spec.scopeLabel(), spec.label(), outcome.revision(), outcome.version(), outcome.tokenExpiresAt());
                return TickResult.RENEWED;
            }
            if ("RENEWING".equals(outcome.state()) || "CONFLICT".equals(outcome.state())) {
                return TickResult.SKIPPED;
            }
            if ("RECONNECTING".equals(outcome.renewalStatus()) || "PERMISSION_DENIED".equals(outcome.renewalStatus())) {
                return TickResult.RECONNECTING;
            }
            if ("ACTION_REQUIRED".equals(outcome.renewalStatus())) {
                return TickResult.ACTION_REQUIRED;
            }
            return TickResult.FAILED;
        } catch (RuntimeException failure) {
            log.warn("Inspection token auto-renewal failed unexpectedly for {} exception={}",
                    spec.label(), failure.getClass().getSimpleName());
            return TickResult.FAILED;
        }
    }

    private Outcome executeRenewal(InspectionRenewalSpec spec, boolean scheduled) {
        if (!activeKeys.add(spec.lockKey())) {
            return new Outcome("RENEWING", "RENEWING",
                    "Token renewal is already in progress for this connection.",
                    effectiveExpiry(spec), spec.revision(), spec.version(),
                    false, false, true, spec.accountName(), spec.accountUid());
        }
        try {
            Instant now = clock.instant();
            if (spec.token() == null || spec.token().isBlank()) {
                spec.recordFailure().record("ACTION_REQUIRED", State.CREDENTIAL_UNAVAILABLE.message(),
                        now, null, spec.consecutiveFailures() + 1, "INSPECTION_RENEWAL_FAILED", "FAILED");
                return errorOutcome(State.CREDENTIAL_UNAVAILABLE.name(), "ACTION_REQUIRED",
                        State.CREDENTIAL_UNAVAILABLE.message(), null, spec.revision(), spec.version(),
                        false, true, spec.accountName(), spec.accountUid());
            }
            Instant currentExpiry = effectiveExpiry(spec);
            if (currentExpiry != null && !currentExpiry.isAfter(now)) {
                String msg = "The saved " + spec.scopeLabel() + " token expired at " + currentExpiry
                        + " UTC. Re-authorize with a fresh bootstrap token to resume automatic renewal.";
                spec.recordFailure().record("ACTION_REQUIRED", msg, now, null,
                        spec.consecutiveFailures() + 1, "INSPECTION_TOKEN_EXPIRED", "DENIED");
                return errorOutcome(State.AUTHENTICATION_FAILED.name(), "ACTION_REQUIRED", msg,
                        currentExpiry, spec.revision(), spec.version(), false, true,
                        spec.accountName(), spec.accountUid());
            }

            String saName = WorkerTokenRenewer.extractServiceAccountName(spec.accountNamespace(), spec.accountName());
            if (saName == null) {
                String msg = "Saved inspection ServiceAccount identity is malformed; re-authorize the connection.";
                spec.recordFailure().record("ACTION_REQUIRED", msg, now, null,
                        spec.consecutiveFailures() + 1, "INSPECTION_IDENTITY_MISMATCH", "DENIED");
                return errorOutcome(State.IDENTITY_MISMATCH.name(), "ACTION_REQUIRED", msg,
                        currentExpiry, spec.revision(), spec.version(), false, true,
                        spec.accountName(), spec.accountUid());
            }

            KubernetesTokenRequester.MintedToken minted;
            try {
                minted = KubernetesTokenRequester.request(
                        policy, json, clock, spec.url(), spec.ca(), spec.token(),
                        spec.accountNamespace(), saName, tokenDurationSeconds, null, spec.scopeLabel());
            } catch (KubernetesTokenRequester.RequestFailure failure) {
                return handleRequestFailure(spec, failure, currentExpiry, now, scheduled);
            }

            // Verify newly issued token identity and read permissions BEFORE persisting.
            try {
                var verified = verifier.verify(spec.url(), spec.ca(), minted.token(),
                        spec.targetNamespace(), spec.targetDeployment());
                if (!verified.accountName().equals(spec.accountName())
                        || !verified.accountUid().equals(spec.accountUid())
                        || !verified.accountNamespace().equals(spec.accountNamespace())) {
                    String msg = "Identity mismatch: the renewed token authenticated as a different ServiceAccount name or UID. Retaining the current credential until reviewed.";
                    spec.recordFailure().record("ACTION_REQUIRED", msg, now, null,
                            spec.consecutiveFailures() + 1, "INSPECTION_IDENTITY_MISMATCH", "DENIED");
                    log.warn("Inspection token renewal rejected for {} due to ServiceAccount identity mismatch.", spec.label());
                    return errorOutcome(State.IDENTITY_MISMATCH.name(), "ACTION_REQUIRED", msg,
                            currentExpiry, spec.revision(), spec.version(), false, true,
                            spec.accountName(), spec.accountUid());
                }
            } catch (InspectionCredentialVerifier.Failure verifyFailure) {
                return handleVerifierFailure(spec, verifyFailure, currentExpiry, now);
            }

            boolean committed = spec.save().save(minted.token(), minted.expiresAt(), now);
            if (!committed) {
                return errorOutcome("CONFLICT", spec.currentRenewalStatus(),
                        "The " + spec.scopeLabel() + " connection changed or was renewed concurrently. Existing newer configuration was preserved.",
                        currentExpiry, spec.revision(), spec.version(), false, true,
                        spec.accountName(), spec.accountUid());
            }
            return new Outcome(
                    State.READY.name(),
                    "READY",
                    capitalize(spec.scopeLabel()) + " ServiceAccount token renewed automatically. Active monitoring and experiments continue uninterrupted.",
                    minted.expiresAt(),
                    spec.revision(),
                    spec.version() + 1,
                    true,
                    false,
                    true,
                    spec.accountName(),
                    spec.accountUid());
        } finally {
            activeKeys.remove(spec.lockKey());
        }
    }

    private Outcome handleRequestFailure(
            InspectionRenewalSpec spec,
            KubernetesTokenRequester.RequestFailure failure,
            Instant currentExpiry,
            Instant now,
            boolean scheduled) {
        int nextFailures = spec.consecutiveFailures() + 1;
        String renewalStatus;
        Instant retryAt;
        String auditAction;
        String auditOutcome = "FAILED";
        String state;
        String message = failure.getMessage();

        switch (failure.kind()) {
            case UNREACHABLE -> {
                state = State.UNREACHABLE.name();
                renewalStatus = "RECONNECTING";
                retryAt = now.plusSeconds(nextBackoffSeconds(nextFailures, null, currentExpiry, now));
                auditAction = "INSPECTION_RENEWAL_RETRY";
            }
            case BUSY -> {
                state = State.BUSY.name();
                renewalStatus = "RECONNECTING";
                retryAt = now.plusSeconds(nextBackoffSeconds(nextFailures, failure.retryAfterSeconds(), currentExpiry, now));
                auditAction = "INSPECTION_RENEWAL_RATE_LIMITED";
            }
            case PERMISSION_DENIED -> {
                state = State.RENEWAL_PERMISSION_DENIED.name();
                renewalStatus = "PERMISSION_DENIED";
                retryAt = now.plusSeconds(300);
                message = failure.getMessage() + " Read-only inspection continues while the current token remains valid.";
                auditAction = "INSPECTION_RENEWAL_FORBIDDEN";
                auditOutcome = "DENIED";
            }
            case AUTHENTICATION_FAILED -> {
                state = State.AUTHENTICATION_FAILED.name();
                renewalStatus = "ACTION_REQUIRED";
                retryAt = null;
                auditAction = "INSPECTION_RENEWAL_UNAUTHORIZED";
                auditOutcome = "DENIED";
            }
            case TLS_FAILED -> {
                state = State.TLS_FAILED.name();
                renewalStatus = "ACTION_REQUIRED";
                retryAt = null;
                auditAction = "INSPECTION_RENEWAL_TLS_FAILED";
            }
            case SCOPE_DENIED -> {
                state = State.SCOPE_DENIED.name();
                renewalStatus = "ACTION_REQUIRED";
                retryAt = null;
                auditAction = "INSPECTION_RENEWAL_SCOPE_DENIED";
                auditOutcome = "DENIED";
            }
            case IDENTITY_MISMATCH -> {
                state = State.IDENTITY_MISMATCH.name();
                renewalStatus = "ACTION_REQUIRED";
                retryAt = null;
                auditAction = "INSPECTION_IDENTITY_MISMATCH";
                auditOutcome = "DENIED";
            }
            case INVALID_RESPONSE -> {
                state = State.INVALID_RESPONSE.name();
                boolean stillUsable = currentExpiry == null || currentExpiry.isAfter(now.plusSeconds(60));
                renewalStatus = stillUsable ? "RECONNECTING" : "ACTION_REQUIRED";
                retryAt = stillUsable ? now.plusSeconds(nextBackoffSeconds(nextFailures, null, currentExpiry, now)) : null;
                message = failure.getMessage() + " Retaining the current credential.";
                auditAction = "INSPECTION_RENEWAL_INVALID";
            }
            default -> {
                state = State.UNREACHABLE.name();
                renewalStatus = "RECONNECTING";
                retryAt = now.plusSeconds(nextBackoffSeconds(nextFailures, null, currentExpiry, now));
                auditAction = "INSPECTION_RENEWAL_FAILED";
            }
        }
        spec.recordFailure().record(renewalStatus, message, now, retryAt, nextFailures, auditAction, auditOutcome);
        if (scheduled) {
            log.warn("Inspection token renewal did not complete for {} state={} status={}", spec.label(), state, renewalStatus);
        }
        return errorOutcome(state, renewalStatus, message, currentExpiry, spec.revision(), spec.version(),
                false, true, spec.accountName(), spec.accountUid());
    }

    private Outcome handleVerifierFailure(
            InspectionRenewalSpec spec,
            InspectionCredentialVerifier.Failure failure,
            Instant currentExpiry,
            Instant now) {
        int nextFailures = spec.consecutiveFailures() + 1;
        String renewalStatus;
        Instant retryAt = null;
        String message;
        switch (failure.state()) {
            case UNREACHABLE, BUSY -> {
                renewalStatus = "RECONNECTING";
                retryAt = now.plusSeconds(nextBackoffSeconds(nextFailures, null, currentExpiry, now));
                message = "Could not verify the replacement inspection token because Kubernetes was temporarily unreachable. Retaining the current credential and retrying.";
            }
            case IDENTITY_MISMATCH -> {
                renewalStatus = "ACTION_REQUIRED";
                message = "Identity mismatch: the replacement token did not authenticate as the expected ServiceAccount. Retaining the current credential.";
            }
            case AUTHENTICATION_FAILED, INVALID_RESPONSE -> {
                boolean stillUsable = currentExpiry == null || currentExpiry.isAfter(now.plusSeconds(60));
                renewalStatus = stillUsable ? "RECONNECTING" : "ACTION_REQUIRED";
                retryAt = stillUsable ? now.plusSeconds(nextBackoffSeconds(nextFailures, null, currentExpiry, now)) : null;
                message = "Replacement inspection token failed verification (" + failure.getMessage() + "). Retaining the current credential.";
            }
            case PERMISSION_DENIED -> {
                renewalStatus = "ACTION_REQUIRED";
                message = "Replacement inspection token lacks required read-only permissions (" + failure.getMessage() + "). Retaining the current credential.";
            }
            default -> {
                renewalStatus = "ACTION_REQUIRED";
                message = failure.getMessage();
            }
        }
        spec.recordFailure().record(renewalStatus, message, now, retryAt, nextFailures,
                "INSPECTION_CANDIDATE_REJECTED", "DENIED");
        return errorOutcome(failure.state().name(), renewalStatus, message, currentExpiry,
                spec.revision(), spec.version(), false, true, spec.accountName(), spec.accountUid());
    }

    static long nextBackoffSeconds(int consecutiveFailures, Integer retryAfterSeconds, Instant currentExpiry, Instant now) {
        if (retryAfterSeconds != null && retryAfterSeconds > 0) {
            return Math.max(30L, Math.min(300L, retryAfterSeconds));
        }
        int exponent = Math.min(Math.max(0, consecutiveFailures - 1), 4);
        long backoff = Math.min(300L, 15L * (1L << exponent));
        if (currentExpiry != null && currentExpiry.isAfter(now)) {
            long remaining = Duration.between(now, currentExpiry).getSeconds();
            if (remaining > 20) {
                backoff = Math.min(backoff, Math.max(15L, remaining / 3));
            }
        }
        return backoff;
    }

    private InspectionRenewalSpec projectSpec(ProjectStore.RenewableProjectInspection proj, String actor, String auditAction) {
        return new InspectionRenewalSpec(
                "project:" + proj.namespace(),
                "project=" + proj.namespace(),
                "project inspection",
                proj.namespace(),
                null,
                proj.revision(),
                proj.version(),
                proj.url(),
                proj.ca(),
                proj.accountName(),
                proj.accountUid(),
                proj.accountNamespace(),
                proj.token(),
                proj.tokenExpiresAt(),
                proj.renewalStatus(),
                proj.nextRetryAt(),
                proj.consecutiveFailures(),
                (newToken, newExp, renewedAt) -> projects.applyRenewedInspectionToken(
                        proj.namespace(), proj.version(), proj.revision(),
                        proj.url(), proj.ca(), proj.accountName(), proj.accountUid(), proj.accountNamespace(),
                        newToken, newExp, renewedAt, actor, auditAction),
                (status, msg, attemptAt, retryAt, failures, failAudit, outcome) -> projects.recordInspectionRenewalStatus(
                        proj.namespace(), proj.version(), proj.revision(),
                        status, msg, attemptAt, retryAt, failures, actor, failAudit, outcome));
    }

    private InspectionRenewalSpec targetSpec(ConnectionStore.RenewableInspection target, String actor, String auditAction) {
        return new InspectionRenewalSpec(
                "target:" + target.targetId(),
                "target=" + target.targetId(),
                "inspection",
                target.targetNamespace(),
                target.targetDeployment(),
                target.revision(),
                target.version(),
                target.url(),
                target.ca(),
                target.accountName(),
                target.accountUid(),
                target.accountNamespace(),
                target.token(),
                target.tokenExpiresAt(),
                target.renewalStatus(),
                target.nextRetryAt(),
                target.consecutiveFailures(),
                (newToken, newExp, renewedAt) -> connections.applyRenewedInspectionToken(
                        target.targetId(), target.version(), target.revision(),
                        target.url(), target.ca(), target.accountName(), target.accountUid(), target.accountNamespace(),
                        newToken, newExp, renewedAt, actor, auditAction),
                (status, msg, attemptAt, retryAt, failures, failAudit, outcome) -> connections.recordInspectionRenewalStatus(
                        target.targetId(), target.version(), target.revision(),
                        status, msg, attemptAt, retryAt, failures, actor, failAudit, outcome));
    }

    private static Instant effectiveExpiry(InspectionRenewalSpec spec) {
        return spec.tokenExpiresAt() != null ? spec.tokenExpiresAt() : JwtExpiry.extractExpiry(spec.token());
    }

    private static String mapVerifierFailureStatus(State state) {
        return switch (state) {
            case UNREACHABLE, BUSY -> "RECONNECTING";
            case PERMISSION_DENIED, RENEWAL_PERMISSION_DENIED -> "PERMISSION_DENIED";
            default -> "ACTION_REQUIRED";
        };
    }

    private static Outcome errorOutcome(
            String state, String renewalStatus, String message, Instant expiresAt,
            Long revision, Long version, boolean inherited, boolean autoRenewable,
            String accountName, String accountUid) {
        return new Outcome(state, renewalStatus, message, expiresAt, revision, version,
                false, inherited, autoRenewable, accountName, accountUid);
    }

    private static String capitalize(String value) {
        return value.isEmpty() ? value : Character.toUpperCase(value.charAt(0)) + value.substring(1);
    }

    private static String safeActor(String actor) {
        return actor == null || actor.isBlank() ? SYSTEM_ACTOR : actor;
    }

    private static long clamp(long value, long min, long max) {
        return Math.max(min, Math.min(max, value));
    }
}
