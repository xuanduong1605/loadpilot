package dev.loadpilot.experiments;

import com.fasterxml.jackson.annotation.JsonAlias;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.integrations.ConnectionProblem;
import dev.loadpilot.integrations.k6.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.*;
import java.util.*;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Durable controller-side orchestration for Automatic Signed Runtime Verification (API v1).
 * Manages lease claiming, namespace mutual exclusion with regular experiments, strict worker-key
 * receipt validation + atomic publication, idempotent retries, and proactive pre-expiry refresh.
 */
@Service
public class RuntimeVerificationService {
    private static final Logger log = LoggerFactory.getLogger(RuntimeVerificationService.class);
    public static final int PROTOCOL_VERSION = 1;
    public static final int INITIAL_LEASE_SECONDS = 900; // 15 minutes (>= 12 minutes per v1 spec)
    private static final int MAX_QUEUED_PER_WORKER = 16;
    private static final int MAX_AUTOMATIC_ATTEMPTS = 3;
    private static final Duration WORKER_ONLINE_WINDOW = Duration.ofMinutes(3);
    private static final Duration ACTIVE_PROFILE_WINDOW = Duration.ofHours(2);

    public record ClaimRequest(
            Integer protocolVersion,
            String workerId,
            String issuerKeyId,
            String verifierSha256
    ) {}

    public record ClaimResponse(
            int protocolVersion,
            UUID requestId,
            Instant leaseExpiresAt,
            String profileSha256,
            RuntimeProbeScopeApi.Review review
    ) {}

    public record ResultSubmission(
            String status,
            String profileSha256,
            String receiptBase64,
            String receiptSha256,
            String code,
            String phase,
            @JsonAlias("detail") String reason
    ) {
        public ResultSubmission(
                String status,
                String profileSha256,
                String receiptBase64,
                String receiptSha256,
                String code) {
            this(status, profileSha256, receiptBase64, receiptSha256, code, null, null);
        }

        @Override public String toString() {
            return "ResultSubmission[status=" + status + ", profileSha256=" + profileSha256
                    + ", receiptSha256=" + receiptSha256 + ", code=" + code + ", phase=" + phase + "]";
        }
    }

    public record SubmissionOutcome(int httpStatus, String code, String message, RequestView request) {}

    public record RequestView(
            UUID id,
            String workerId,
            String runnerNamespace,
            UUID snapshotId,
            UUID targetId,
            String profileSha256,
            String status,
            int attemptNumber,
            String triggerSource,
            Instant createdAt,
            Instant claimedAt,
            Instant leaseExpiresAt,
            Instant completedAt,
            @JsonInclude(JsonInclude.Include.NON_NULL) String resultCode,
            @JsonInclude(JsonInclude.Include.NON_NULL) String resultPhase,
            @JsonInclude(JsonInclude.Include.NON_NULL) String resultDetail,
            @JsonInclude(JsonInclude.Include.NON_NULL) Instant receiptValidUntil,
            @JsonInclude(JsonInclude.Include.NON_NULL) Integer receiptVerifiedNodes
    ) {}

    public record SnapshotStatus(
            UUID snapshotId,
            boolean enrolled,
            String workerId,
            String workerDisplayName,
            boolean workerOnline,
            Instant workerLastSeenAt,
            String profileSha256,
            @JsonInclude(JsonInclude.Include.NON_NULL) RequestView request,
            @JsonInclude(JsonInclude.Include.NON_NULL) String ineligibleReason
    ) {}

    private record RequestRow(
            UUID id,
            String workerId,
            String runnerNamespace,
            UUID snapshotId,
            UUID targetId,
            String profileSha256,
            String status,
            int attemptNumber,
            String triggerSource,
            String requestedBy,
            Instant leaseExpiresAt,
            String reviewJson,
            String resultCode,
            String resultPhase,
            String resultDetail,
            String receiptSha256,
            UUID receiptVerificationId,
            String receiptIssuerKeyId,
            Instant receiptValidUntil,
            Integer receiptVerifiedNodes,
            Instant createdAt,
            Instant claimedAt,
            Instant completedAt
    ) {
        RequestView toView() {
            return new RequestView(id, workerId, runnerNamespace, snapshotId, targetId, profileSha256,
                    status, attemptNumber, triggerSource, createdAt, claimedAt, leaseExpiresAt, completedAt,
                    resultCode, resultPhase, resultDetail, receiptValidUntil, receiptVerifiedNodes);
        }
    }

    private final JdbcTemplate db;
    private final TransactionTemplate tx;
    private final RuntimeVerifierStore verifiers;
    private final ExperimentSnapshots.Store snapshots;
    private final RuntimeProbeScopeApi probeScope;
    private final ExecutionRuntimePolicy runtimePolicy;
    private final RuntimeAdmission admission;
    private final ObjectMapper json;
    private final Clock clock;
    private final int refreshLeadSeconds;
    private final boolean monitoring;

    @Autowired
    public RuntimeVerificationService(
            JdbcTemplate db,
            PlatformTransactionManager txManager,
            RuntimeVerifierStore verifiers,
            ExperimentSnapshots.Store snapshots,
            RuntimeProbeScopeApi probeScope,
            ExecutionRuntimePolicy runtimePolicy,
            RuntimeAdmission admission,
            ObjectMapper json,
            @Value("${platform.execution.runtime-verification-refresh-lead-seconds:300}") int refreshLeadSeconds,
            @Value("${platform.execution.monitor-enabled:false}") boolean monitoring) {
        this(db, txManager, verifiers, snapshots, probeScope, runtimePolicy, admission, json, Clock.systemUTC(),
                refreshLeadSeconds, monitoring);
    }

    RuntimeVerificationService(
            JdbcTemplate db,
            PlatformTransactionManager txManager,
            RuntimeVerifierStore verifiers,
            ExperimentSnapshots.Store snapshots,
            RuntimeProbeScopeApi probeScope,
            ExecutionRuntimePolicy runtimePolicy,
            RuntimeAdmission admission,
            ObjectMapper json,
            Clock clock,
            int refreshLeadSeconds,
            boolean monitoring) {
        this.db = db;
        this.tx = new TransactionTemplate(txManager);
        this.verifiers = verifiers;
        this.snapshots = snapshots;
        this.probeScope = probeScope;
        this.runtimePolicy = runtimePolicy;
        this.admission = admission;
        this.json = json;
        this.clock = clock;
        this.refreshLeadSeconds = Math.max(60, Math.min(600, refreshLeadSeconds));
        this.monitoring = monitoring;
    }

    /** True while an enrolled worker holds an active VERIFYING lease in the given worker namespace. */
    public boolean hasActiveLeaseInNamespace(String runnerNamespace) {
        if (runnerNamespace == null || runnerNamespace.isBlank()) return false;
        Instant now = clock.instant();
        Boolean active = db.queryForObject("""
                SELECT EXISTS (
                    SELECT 1 FROM runtime_verification_request
                    WHERE runner_namespace = ? AND status = 'VERIFYING'
                      AND (lease_expires_at IS NULL OR lease_expires_at > ?)
                )
                """, Boolean.class, runnerNamespace, OffsetDateTime.ofInstant(now, ZoneOffset.UTC));
        return Boolean.TRUE.equals(active);
    }

    /** True when any regular experiment run is queued, active, or has unverified worker resources in this worker namespace or scope. */
    public boolean hasActiveExperimentInWorkerNamespace(RuntimeVerifierStore.WorkerView worker) {
        Boolean byRunnerNs = db.queryForObject("""
                SELECT EXISTS (
                    SELECT 1 FROM experiment_run r
                    JOIN registered_target t ON t.id = r.target_id
                    LEFT JOIN worker_connection wc ON wc.target_id = t.id
                    LEFT JOIN project_worker_connection pwc ON pwc.namespace = t.namespace
                    WHERE (r.status IN ('QUEUED','SUBMITTING','RUNNING','STOPPING','RECOVERY_REQUIRED')
                           OR %s)
                      AND COALESCE(wc.runner_namespace, pwc.runner_namespace) = ?
                )
                """.formatted(WorkerRecoveryStore.UNVERIFIED_RESOURCES),
                Boolean.class, worker.runnerNamespace());
        if (Boolean.TRUE.equals(byRunnerNs)) return true;
        if (worker.targetIds() != null && !worker.targetIds().isEmpty()) {
            for (UUID targetId : worker.targetIds()) {
                Boolean byTarget = db.queryForObject("""
                        SELECT EXISTS (
                            SELECT 1 FROM experiment_run r
                            WHERE r.target_id = ?
                              AND (r.status IN ('QUEUED','SUBMITTING','RUNNING','STOPPING','RECOVERY_REQUIRED')
                                   OR %s)
                        )
                        """.formatted(WorkerRecoveryStore.UNVERIFIED_RESOURCES), Boolean.class, targetId);
                if (Boolean.TRUE.equals(byTarget)) return true;
            }
            return false;
        }
        if (worker.projectNamespace() != null && !worker.projectNamespace().isBlank()) {
            Boolean byProject = db.queryForObject("""
                    SELECT EXISTS (
                        SELECT 1 FROM experiment_run r
                        JOIN registered_target t ON t.id = r.target_id
                        WHERE t.namespace = ?
                          AND (r.status IN ('QUEUED','SUBMITTING','RUNNING','STOPPING','RECOVERY_REQUIRED')
                               OR %s)
                    )
                    """.formatted(WorkerRecoveryStore.UNVERIFIED_RESOURCES), Boolean.class, worker.projectNamespace());
            return Boolean.TRUE.equals(byProject);
        }
        return false;
    }

    /** Operator-facing inspection of automatic verification availability and latest status for a finalized snapshot. */
    public SnapshotStatus snapshotStatus(UUID snapshotId) {
        expireStaleLeases();
        var snapshot = snapshots.get(snapshotId);
        var inputs = snapshot.inputs();
        if (!"SINGLE_RUN".equals(inputs.mode())) {
            return new SnapshotStatus(snapshotId, false, null, null, false, null, null, null,
                    "Automatic verification applies to single-run execution snapshots.");
        }
        String runnerNs;
        try {
            runnerNs = runtimePolicy.current().namespace();
        } catch (RuntimeException unconfigured) {
            return new SnapshotStatus(snapshotId, false, null, null, false, null, null, null,
                    "Execution runtime policy is not configured.");
        }
        var target = inputs.target();
        var workerOpt = verifiers.findAuthorizedWorker(target.id(), target.namespace(), runnerNs);
        String profileSha = null;
        String scopeError = null;
        try {
            var review = probeScope.review(snapshotId);
            profileSha = SignedRuntimeEvidence.profile(review.sourcePlan(), json);
        } catch (RuntimeException problem) {
            scopeError = problem.getMessage() != null ? problem.getMessage() : "Execution probe scope cannot be generated for this snapshot.";
        }
        if (workerOpt.isEmpty()) {
            return new SnapshotStatus(snapshotId, false, null, null, false, null, profileSha, null,
                    scopeError != null ? scopeError : "No enrolled automatic verifier worker covers this service and worker namespace.");
        }
        var worker = workerOpt.get();
        boolean online = isWorkerOnline(worker);
        RequestView latest = null;
        if (profileSha != null) {
            latest = findLatestRequest(worker.workerId(), profileSha).map(RequestRow::toView).orElse(null);
        } else {
            latest = findLatestRequestForSnapshot(worker.workerId(), snapshotId).map(RequestRow::toView).orElse(null);
        }
        return new SnapshotStatus(snapshotId, true, worker.workerId(), worker.displayName(),
                online, worker.lastSeenAt(), profileSha, latest, scopeError);
    }

    /**
     * Operator-triggered automatic verification request for a finalized single-run snapshot.
     * Coalesces concurrent requests on (workerId, profileSha256).
     */
    public SnapshotStatus requestForSnapshot(UUID snapshotId, String triggerSource, String actor, boolean force) {
        expireStaleLeases();
        var snapshot = snapshots.get(snapshotId);
        var inputs = snapshot.inputs();
        inputs.requireCurrentSingleRun();
        var review = probeScope.review(snapshotId);
        String profileSha = SignedRuntimeEvidence.profile(review.sourcePlan(), json);
        String runnerNs = runtimePolicy.current().namespace();
        var target = inputs.target();
        var worker = verifiers.findAuthorizedWorker(target.id(), target.namespace(), runnerNs)
                .orElseThrow(() -> new ConnectionProblem(409, "VERIFIER_NOT_ENROLLED",
                        "No enrolled runtime verifier worker is authorized for this service and worker namespace."));
        if (!force && admission.checksProfileOnReadiness()) {
            var preflight = admission.preflight(review.sourcePlan());
            if (preflight.ready() && preflight.validUntil() != null
                    && preflight.validUntil().isAfter(clock.instant().plusSeconds(refreshLeadSeconds))) {
                RequestView latest = findLatestRequest(worker.workerId(), profileSha).map(RequestRow::toView).orElse(null);
                return new SnapshotStatus(snapshotId, true, worker.workerId(), worker.displayName(),
                        isWorkerOnline(worker), worker.lastSeenAt(), profileSha, latest, null);
            }
        }
        RequestView activeOrNew = enqueueCoalesced(worker, snapshotId, target.id(), profileSha,
                triggerSource == null ? "OPERATOR" : triggerSource, actor == null ? "operator" : actor, 1);
        return new SnapshotStatus(snapshotId, true, worker.workerId(), worker.displayName(),
                isWorkerOnline(worker), worker.lastSeenAt(), profileSha, activeOrNew, null);
    }

    /** Best-effort enqueue used by internal orchestrators (Adaptive / Optimization) when a derived trial needs verification. */
    public Optional<RequestView> enqueueForSystem(UUID snapshotId, String triggerSource, String actor) {
        try {
            var status = requestForSnapshot(snapshotId, triggerSource, actor, false);
            return Optional.ofNullable(status.request());
        } catch (RuntimeException ignored) {
            return Optional.empty();
        }
    }

    /**
     * Worker API v1: POST /api/workers/runtime-verification/v1/claim
     * Authenticates exact worker identity & approved verifier artifact checksum, defers while any
     * regular experiment is active in the worker namespace, and issues one 15-minute lease.
     */
    public Optional<ClaimResponse> claim(RuntimeVerifierStore.WorkerView authenticated, ClaimRequest req) {
        if (req == null || req.protocolVersion() == null || req.protocolVersion() != PROTOCOL_VERSION) {
            throw new ConnectionProblem(400, "UNSUPPORTED_PROTOCOL", "Only runtime verification protocolVersion 1 is supported.");
        }
        if (!authenticated.workerId().equals(req.workerId()) || !authenticated.issuerKeyId().equals(req.issuerKeyId())) {
            throw new ConnectionProblem(403, "WORKER_IDENTITY_MISMATCH", "Claim workerId and issuerKeyId must match the authenticated worker.");
        }
        if (req.verifierSha256() == null || !authenticated.verifierSha256().equalsIgnoreCase(req.verifierSha256().trim())) {
            throw new ConnectionProblem(409, "VERIFIER_ARTIFACT_MISMATCH",
                    "Installed verifier artifact checksum does not match the controller's enrolled checksum.");
        }
        verifiers.recordHeartbeat(authenticated.workerId());
        expireStaleLeases();

        if (hasActiveExperimentInWorkerNamespace(authenticated)) {
            return Optional.empty();
        }
        if (hasActiveLeaseInNamespace(authenticated.runnerNamespace())) {
            return Optional.empty();
        }

        return tx.execute(status -> {
            // Serialize claims for this runner namespace so two workers never run probes simultaneously in the same namespace.
            db.queryForObject("SELECT pg_advisory_xact_lock(hashtextextended(?::text, 43)) IS NULL",
                    Boolean.class, "rv-ns:" + authenticated.runnerNamespace());
            if (hasActiveExperimentInWorkerNamespace(authenticated) || hasActiveLeaseInNamespace(authenticated.runnerNamespace())) {
                return Optional.empty();
            }
            var candidates = db.query("""
                    SELECT * FROM runtime_verification_request
                    WHERE worker_id = ? AND status = 'QUEUED'
                    ORDER BY created_at ASC, id ASC
                    FOR UPDATE SKIP LOCKED
                    LIMIT 5
                    """, this::mapRequest, authenticated.workerId());

            for (var candidate : candidates) {
                RuntimeProbeScopeApi.Review review;
                String currentProfile;
                try {
                    var snap = snapshots.get(candidate.snapshotId());
                    var target = snap.inputs().target();
                    if (!authenticated.authorizes(target.id(), target.namespace(), authenticated.runnerNamespace())) {
                        markRequestFailedTx(candidate.id(), "WORKER_UNAUTHORIZED",
                                "Worker is no longer authorized for this target or namespace.");
                        continue;
                    }
                    review = probeScope.review(candidate.snapshotId());
                    currentProfile = SignedRuntimeEvidence.profile(review.sourcePlan(), json);
                } catch (RuntimeException invalidScope) {
                    markRequestFailedTx(candidate.id(), "SCOPE_INVALID",
                            sanitizeMessage(invalidScope.getMessage(), "Execution probe scope is no longer valid."));
                    continue;
                }
                if (!candidate.profileSha256().equals(currentProfile)) {
                    markRequestFailedTx(candidate.id(), "SCOPE_CHANGED",
                            "Reviewed snapshot profile changed before verification began.");
                    continue;
                }
                Instant now = clock.instant();
                Instant leaseExpires = now.plusSeconds(INITIAL_LEASE_SECONDS);
                String reviewJson;
                try {
                    reviewJson = json.writeValueAsString(review);
                } catch (Exception serialize) {
                    throw new IllegalStateException("Failed to serialize review scope.", serialize);
                }
                db.update("""
                        UPDATE runtime_verification_request
                        SET status = 'VERIFYING',
                            claimed_at = ?,
                            lease_expires_at = ?,
                            review_json = ?,
                            updated_at = ?
                        WHERE id = ? AND status = 'QUEUED'
                        """,
                        OffsetDateTime.ofInstant(now, ZoneOffset.UTC),
                        OffsetDateTime.ofInstant(leaseExpires, ZoneOffset.UTC),
                        reviewJson,
                        OffsetDateTime.ofInstant(now, ZoneOffset.UTC),
                        candidate.id());
                return Optional.of(new ClaimResponse(
                        PROTOCOL_VERSION,
                        candidate.id(),
                        leaseExpires,
                        currentProfile,
                        review
                ));
            }
            return Optional.empty();
        });
    }

    /**
     * Worker API v1: PUT /api/workers/runtime-verification/v1/leases/{requestId}/result
     * Strictly validates ownership, idempotency, expiry/410, worker-specific Ed25519 signature,
     * live cluster state, and atomic compare-and-set publication.
     */
    public SubmissionOutcome submitResult(
            RuntimeVerifierStore.WorkerView authenticated,
            UUID requestId,
            ResultSubmission submission) {
        if (requestId == null || submission == null || submission.status() == null || submission.status().isBlank()) {
            return new SubmissionOutcome(400, "INVALID_RESULT", "Result status is required.", null);
        }
        String submittedStatus = submission.status().trim().toUpperCase(Locale.ROOT);
        if (!Set.of("SUCCEEDED", "FAILED", "INTERRUPTED").contains(submittedStatus)) {
            return new SubmissionOutcome(400, "INVALID_STATUS", "Status must be SUCCEEDED, FAILED, or INTERRUPTED.", null);
        }
        verifiers.recordHeartbeat(authenticated.workerId());

        // Phase 1: Lock lease row and validate ownership, idempotency, expiry, and state transition.
        var initial = tx.execute(txStatus -> {
            var rows = db.query("SELECT * FROM runtime_verification_request WHERE id = ? FOR UPDATE", this::mapRequest, requestId);
            if (rows.isEmpty()) {
                return new LockCheck(null, new SubmissionOutcome(410, "LEASE_GONE", "Verification lease no longer exists.", null));
            }
            var row = rows.getFirst();
            if (!authenticated.workerId().equals(row.workerId())) {
                return new LockCheck(null, new SubmissionOutcome(403, "WORKER_MISMATCH", "This lease belongs to another worker.", null));
            }
            Instant now = clock.instant();
            // Idempotent duplicate of the exact same terminal result -> 200 OK.
            if (isTerminal(row.status())) {
                if (isIdempotentReplay(row, submittedStatus, submission)) {
                    return new LockCheck(null, new SubmissionOutcome(200, "ACCEPTED_IDEMPOTENT", "Duplicate result already recorded.", row.toView()));
                }
                return new LockCheck(null, new SubmissionOutcome(410, "LEASE_CLOSED",
                        "Verification lease is already closed with status " + row.status() + ".", row.toView()));
            }
            if (!"VERIFYING".equals(row.status())) {
                return new LockCheck(null, new SubmissionOutcome(410, "LEASE_NOT_CLAIMED", "Verification lease is not active.", row.toView()));
            }
            if (row.leaseExpiresAt() != null && !row.leaseExpiresAt().isAfter(now)) {
                db.update("""
                        UPDATE runtime_verification_request
                        SET status='EXPIRED', result_code='LEASE_EXPIRED',
                            result_detail='Verification lease expired before result publication.',
                            completed_at=?, updated_at=?
                        WHERE id=?
                        """, OffsetDateTime.ofInstant(now, ZoneOffset.UTC), OffsetDateTime.ofInstant(now, ZoneOffset.UTC), requestId);
                return new LockCheck(null, new SubmissionOutcome(410, "LEASE_EXPIRED",
                        "Verification lease expired and is no longer accepted.", findById(requestId).map(RequestRow::toView).orElse(null)));
            }
            if (!"SUCCEEDED".equals(submittedStatus)) {
                String safeCode = sanitizeCode(submission.code(), "FAILED".equals(submittedStatus) ? "VERIFICATION_FAILED" : "INTERRUPTED");
                String safePhase = sanitizePhase(submission.phase());
                String safeReason = sanitizeFailureReason(submission.reason());
                String detail = formatWorkerFailureDetail(submittedStatus, safeCode, safePhase, safeReason);
                db.update("""
                        UPDATE runtime_verification_request
                        SET status=?, result_code=?, result_phase=?, result_detail=?, completed_at=?, updated_at=?
                        WHERE id=?
                        """, submittedStatus, safeCode, safePhase, detail,
                        OffsetDateTime.ofInstant(now, ZoneOffset.UTC), OffsetDateTime.ofInstant(now, ZoneOffset.UTC), requestId);
                audit(authenticated.workerId(), "RUNTIME_VERIFICATION_" + submittedStatus, safeCode);
                return new LockCheck(null, new SubmissionOutcome(200, safeCode, detail, findById(requestId).map(RequestRow::toView).orElse(null)));
            }
            return new LockCheck(row, null);
        });

        if (initial == null || initial.immediateOutcome() != null) {
            return initial == null ? new SubmissionOutcome(410, "LEASE_GONE", "Verification lease unavailable.", null) : initial.immediateOutcome();
        }

        // Phase 2: Validate receipt payload, digest, signature (strictly against THIS worker's key), and live cluster state OUTSIDE DB lock.
        RequestRow lease = initial.row();
        if (submission.profileSha256() == null || !lease.profileSha256().equalsIgnoreCase(submission.profileSha256().trim())) {
            return recordVerificationFailure(authenticated, lease.id(), "PROFILE_MISMATCH",
                    "Uploaded receipt profileSha256 does not match the leased profile.", 422);
        }
        byte[] envelopeBytes;
        try {
            if (submission.receiptBase64() == null || submission.receiptBase64().isBlank() || submission.receiptBase64().length() > 200_000) {
                throw new IllegalArgumentException("Receipt Base64 missing or exceeds maximum size.");
            }
            envelopeBytes = Base64.getDecoder().decode(submission.receiptBase64().trim());
            if (envelopeBytes.length == 0 || envelopeBytes.length > 131_072) {
                throw new IllegalArgumentException("Decoded receipt exceeds 128 KiB bound.");
            }
        } catch (IllegalArgumentException badBase64) {
            return recordVerificationFailure(authenticated, lease.id(), "RECEIPT_ENCODING_INVALID",
                    "Uploaded receiptBase64 is invalid or exceeds size limits.", 422);
        }
        String computedSha = sha256Hex(envelopeBytes);
        if (submission.receiptSha256() == null || !computedSha.equalsIgnoreCase(submission.receiptSha256().trim())) {
            return recordVerificationFailure(authenticated, lease.id(), "RECEIPT_DIGEST_MISMATCH",
                    "Decoded receipt SHA-256 does not match receiptSha256.", 422);
        }
        RuntimeProbeScopeApi.Review leasedReview;
        try {
            if (lease.reviewJson() == null || lease.reviewJson().isBlank()) {
                throw new IllegalStateException("Leased review scope missing.");
            }
            leasedReview = json.readValue(lease.reviewJson(), RuntimeProbeScopeApi.Review.class);
        } catch (Exception badReview) {
            return recordVerificationFailure(authenticated, lease.id(), "SCOPE_INVALID",
                    "Stored review scope could not be loaded for receipt validation.", 422);
        }
        PublicKey workerPublicKey;
        try {
            workerPublicKey = SignedRuntimeEvidence.parseEd25519PublicKey(authenticated.publicKeySpkiB64());
        } catch (IllegalArgumentException badKey) {
            return recordVerificationFailure(authenticated, lease.id(), "SIGNATURE_INVALID",
                    "Enrolled worker public key is invalid.", 422);
        }

        // Re-check worker target authorization before accepting publication.
        try {
            var snap = snapshots.get(lease.snapshotId());
            if (!authenticated.authorizes(snap.inputs().target().id(), snap.inputs().target().namespace(), authenticated.runnerNamespace())) {
                return recordVerificationFailure(authenticated, lease.id(), "WORKER_UNAUTHORIZED",
                        "Worker is no longer authorized for this target.", 403);
            }
        } catch (RuntimeException gone) {
            return recordVerificationFailure(authenticated, lease.id(), "SCOPE_INVALID",
                    "Snapshot or target is no longer valid.", 422);
        }

        RuntimeAdmission.PublishedReceipt published;
        try {
            published = admission.verifyAndPublish(
                    leasedReview.sourcePlan(),
                    envelopeBytes,
                    authenticated.issuerKeyId(),
                    workerPublicKey);
        } catch (RuntimeAdmission.Rejection rejected) {
            String code = sanitizeCode(rejected.code(), "VERIFICATION_FAILED");
            int status = "RUNTIME_STATE_CHANGED".equals(code) || "ACTIVE_EGRESS_POLICY".equals(code) ? 409 : 422;
            return recordVerificationFailure(authenticated, lease.id(), code,
                    sanitizeMessage(rejected.getMessage(), "Uploaded receipt failed runtime admission validation."), status);
        } catch (RuntimeException failed) {
            return recordVerificationFailure(authenticated, lease.id(), "VERIFICATION_FAILED",
                    sanitizeMessage(failed.getMessage(), "Uploaded receipt failed validation."), 422);
        }

        // Phase 3: Re-lock lease row (verify it hasn't expired or been superseded during validation) and persist SUCCEEDED audit.
        String envelopeJsonText = new String(envelopeBytes, StandardCharsets.UTF_8);
        return tx.execute(txStatus -> {
            var rows = db.query("SELECT * FROM runtime_verification_request WHERE id = ? FOR UPDATE", this::mapRequest, requestId);
            if (rows.isEmpty()) {
                return new SubmissionOutcome(410, "LEASE_GONE", "Verification lease no longer exists.", null);
            }
            var current = rows.getFirst();
            Instant now = clock.instant();
            if ("SUCCEEDED".equals(current.status()) && computedSha.equals(current.receiptSha256())) {
                return new SubmissionOutcome(200, "ACCEPTED_IDEMPOTENT", "Duplicate result already recorded.", current.toView());
            }
            if (!"VERIFYING".equals(current.status()) || (current.leaseExpiresAt() != null && !current.leaseExpiresAt().isAfter(now))) {
                return new SubmissionOutcome(410, "LEASE_EXPIRED", "Verification lease expired before finalization.", current.toView());
            }
            String detail = published.installed()
                    ? "Verified across " + published.verifiedNodes() + " node(s) until " + published.validUntil() + " UTC."
                    : "Verified; a newer receipt for this profile was already installed.";
            db.update("""
                    UPDATE runtime_verification_request
                    SET status = 'SUCCEEDED',
                        result_code = 'VERIFIED',
                        result_phase = NULL,
                        result_detail = ?,
                        receipt_sha256 = ?,
                        receipt_verification_id = ?,
                        receipt_issuer_key_id = ?,
                        receipt_valid_until = ?,
                        receipt_verified_nodes = ?,
                        receipt_envelope_json = ?,
                        completed_at = ?,
                        updated_at = ?
                    WHERE id = ?
                    """,
                    detail,
                    computedSha,
                    published.verificationId(),
                    authenticated.issuerKeyId(),
                    OffsetDateTime.ofInstant(published.validUntil(), ZoneOffset.UTC),
                    published.verifiedNodes(),
                    envelopeJsonText,
                    OffsetDateTime.ofInstant(now, ZoneOffset.UTC),
                    OffsetDateTime.ofInstant(now, ZoneOffset.UTC),
                    requestId);
            audit(authenticated.workerId(), "RUNTIME_VERIFICATION_SUCCEEDED", "SUCCESS");
            log.info("runtime_verification_succeeded worker_id={} request_id={} profile={} nodes={} valid_until={} installed={}",
                    authenticated.workerId(), requestId, lease.profileSha256().substring(0, 12),
                    published.verifiedNodes(), published.validUntil(), published.installed());
            return new SubmissionOutcome(200, "VERIFIED", detail, findById(requestId).map(RequestRow::toView).orElse(null));
        });
    }

    /** Periodic maintenance: expire timed-out leases, retry with bounded backoff, and refresh expiring active profiles. */
    public void scheduledTick() {
        expireStaleLeases();
        if (!monitoring) return;
        retryEligibleFailedOrExpired();
        refreshExpiringActiveProfiles();
    }

    public int expireStaleLeases() {
        Instant now = clock.instant();
        return db.update("""
                UPDATE runtime_verification_request
                SET status = 'EXPIRED',
                    result_code = 'LEASE_EXPIRED',
                    result_detail = 'Verification lease expired before worker reported a result.',
                    completed_at = ?,
                    updated_at = ?
                WHERE status = 'VERIFYING' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
                """,
                OffsetDateTime.ofInstant(now, ZoneOffset.UTC),
                OffsetDateTime.ofInstant(now, ZoneOffset.UTC),
                OffsetDateTime.ofInstant(now, ZoneOffset.UTC));
    }

    private void retryEligibleFailedOrExpired() {
        Instant now = clock.instant();
        Instant cutoff = now.minus(Duration.ofMinutes(30));
        var candidates = db.query("""
                SELECT DISTINCT ON (worker_id, profile_sha256) *
                FROM runtime_verification_request
                WHERE created_at >= ?
                ORDER BY worker_id, profile_sha256, created_at DESC
                """, this::mapRequest, OffsetDateTime.ofInstant(cutoff, ZoneOffset.UTC));

        for (var last : candidates) {
            if (!Set.of("EXPIRED", "INTERRUPTED", "FAILED").contains(last.status())) continue;
            if (last.attemptNumber() >= MAX_AUTOMATIC_ATTEMPTS) continue;
            if (Set.of("WORKER_DISABLED", "WORKER_UNAUTHORIZED", "SCOPE_INVALID", "SCOPE_CHANGED", "SIGNATURE_INVALID").contains(last.resultCode())) {
                continue;
            }
            Instant refTime = last.completedAt() != null ? last.completedAt() : last.createdAt();
            long backoffSeconds = 30L * (1L << Math.min(2, last.attemptNumber() - 1));
            if (refTime.plusSeconds(backoffSeconds).isAfter(now)) continue;

            verifiers.find(last.workerId()).filter(RuntimeVerifierStore.WorkerView::enabled).ifPresent(worker -> {
                if (!hasActiveExperimentInWorkerNamespace(worker)) {
                    try {
                        enqueueCoalesced(worker, last.snapshotId(), last.targetId(), last.profileSha256(),
                                "SCHEDULER", "runtime-verification-scheduler", last.attemptNumber() + 1);
                    } catch (RuntimeException ignored) {
                        // Queue full or already coalesced; will try on next tick.
                    }
                }
            });
        }
    }

    private void refreshExpiringActiveProfiles() {
        Instant now = clock.instant();
        Instant recentCutoff = now.minus(ACTIVE_PROFILE_WINDOW);
        Instant refreshBefore = now.plusSeconds(refreshLeadSeconds);
        var expiring = db.query("""
                SELECT DISTINCT ON (worker_id, profile_sha256) *
                FROM runtime_verification_request
                WHERE status = 'SUCCEEDED'
                  AND completed_at >= ?
                  AND receipt_valid_until IS NOT NULL
                  AND receipt_valid_until > ?
                  AND receipt_valid_until <= ?
                ORDER BY worker_id, profile_sha256, completed_at DESC
                LIMIT 8
                """, this::mapRequest,
                OffsetDateTime.ofInstant(recentCutoff, ZoneOffset.UTC),
                OffsetDateTime.ofInstant(now, ZoneOffset.UTC),
                OffsetDateTime.ofInstant(refreshBefore, ZoneOffset.UTC));

        for (var prev : expiring) {
            verifiers.find(prev.workerId()).filter(RuntimeVerifierStore.WorkerView::enabled).ifPresent(worker -> {
                if (!hasActiveExperimentInWorkerNamespace(worker) && !hasActiveLeaseInNamespace(worker.runnerNamespace())) {
                    try {
                        var review = probeScope.review(prev.snapshotId());
                        String currentProfile = SignedRuntimeEvidence.profile(review.sourcePlan(), json);
                        if (currentProfile.equals(prev.profileSha256())) {
                            enqueueCoalesced(worker, prev.snapshotId(), prev.targetId(), currentProfile,
                                    "SCHEDULER", "runtime-verification-scheduler", 1);
                        }
                    } catch (RuntimeException ignored) {
                        // Scope changed or worker busy; skip proactive refresh cleanly.
                    }
                }
            });
        }
    }

    private RequestView enqueueCoalesced(
            RuntimeVerifierStore.WorkerView worker,
            UUID snapshotId,
            UUID targetId,
            String profileSha256,
            String triggerSource,
            String actor,
            int attemptNumber) {
        return tx.execute(txStatus -> {
            db.queryForObject("SELECT pg_advisory_xact_lock(hashtextextended(?::text, 44)) IS NULL",
                    Boolean.class, worker.workerId() + ":" + profileSha256);
            var existing = db.query("""
                    SELECT * FROM runtime_verification_request
                    WHERE worker_id = ? AND profile_sha256 = ? AND status IN ('QUEUED', 'VERIFYING')
                    ORDER BY created_at DESC
                    LIMIT 1
                    """, this::mapRequest, worker.workerId(), profileSha256);
            if (!existing.isEmpty()) {
                return existing.getFirst().toView();
            }
            Integer queuedCount = db.queryForObject(
                    "SELECT COUNT(*) FROM runtime_verification_request WHERE worker_id = ? AND status = 'QUEUED'",
                    Integer.class, worker.workerId());
            if (queuedCount != null && queuedCount >= MAX_QUEUED_PER_WORKER) {
                throw new ConnectionProblem(429, "VERIFICATION_QUEUE_FULL",
                        "Verification queue for worker '" + worker.workerId() + "' is full. Try again shortly.");
            }
            UUID id = UUID.randomUUID();
            Instant now = clock.instant();
            try {
                db.update("""
                        INSERT INTO runtime_verification_request(
                            id, worker_id, runner_namespace, snapshot_id, target_id, profile_sha256,
                            status, attempt_number, trigger_source, requested_by, created_at, updated_at
                        ) VALUES (?,?,?,?,?,?,'QUEUED',?,?,?,?,?)
                        """,
                        id, worker.workerId(), worker.runnerNamespace(), snapshotId, targetId, profileSha256,
                        Math.max(1, attemptNumber), triggerSource, actor,
                        OffsetDateTime.ofInstant(now, ZoneOffset.UTC), OffsetDateTime.ofInstant(now, ZoneOffset.UTC));
            } catch (DataIntegrityViolationException race) {
                return db.query("""
                        SELECT * FROM runtime_verification_request
                        WHERE worker_id = ? AND profile_sha256 = ? AND status IN ('QUEUED', 'VERIFYING')
                        ORDER BY created_at DESC LIMIT 1
                        """, this::mapRequest, worker.workerId(), profileSha256).getFirst().toView();
            }
            return findById(id).orElseThrow().toView();
        });
    }

    private SubmissionOutcome recordVerificationFailure(
            RuntimeVerifierStore.WorkerView authenticated, UUID requestId, String code, String detail, int httpStatus) {
        return tx.execute(txStatus -> {
            Instant now = clock.instant();
            var rows = db.query("SELECT * FROM runtime_verification_request WHERE id = ? FOR UPDATE", this::mapRequest, requestId);
            if (rows.isEmpty()) {
                return new SubmissionOutcome(410, "LEASE_GONE", "Verification lease no longer exists.", null);
            }
            var row = rows.getFirst();
            if ("VERIFYING".equals(row.status())) {
                String phase = "RUNTIME_STATE_CHANGED".equals(code) || "ACTIVE_EGRESS_POLICY".equals(code) || "RUNTIME_UNAVAILABLE".equals(code)
                        ? "CLUSTER_ADMISSION" : "RECEIPT_VALIDATION";
                db.update("""
                        UPDATE runtime_verification_request
                        SET status = 'FAILED', result_code = ?, result_phase = ?, result_detail = ?, completed_at = ?, updated_at = ?
                        WHERE id = ?
                        """, code, phase, detail,
                        OffsetDateTime.ofInstant(now, ZoneOffset.UTC), OffsetDateTime.ofInstant(now, ZoneOffset.UTC), requestId);
                audit(authenticated.workerId(), "RUNTIME_VERIFICATION_REJECTED", code);
            }
            log.warn("runtime_verification_rejected worker_id={} request_id={} code={}", authenticated.workerId(), requestId, code);
            return new SubmissionOutcome(httpStatus, code, detail, findById(requestId).map(RequestRow::toView).orElse(null));
        });
    }

    private void markRequestFailedTx(UUID requestId, String code, String detail) {
        Instant now = clock.instant();
        db.update("""
                UPDATE runtime_verification_request
                SET status = 'FAILED', result_code = ?, result_detail = ?, completed_at = ?, updated_at = ?
                WHERE id = ?
                """, code, detail,
                OffsetDateTime.ofInstant(now, ZoneOffset.UTC), OffsetDateTime.ofInstant(now, ZoneOffset.UTC), requestId);
    }

    private Optional<RequestRow> findById(UUID id) {
        var rows = db.query("SELECT * FROM runtime_verification_request WHERE id = ?", this::mapRequest, id);
        return rows.stream().findFirst();
    }

    private Optional<RequestRow> findLatestRequest(String workerId, String profileSha256) {
        var rows = db.query("""
                SELECT * FROM runtime_verification_request
                WHERE worker_id = ? AND profile_sha256 = ?
                ORDER BY created_at DESC LIMIT 1
                """, this::mapRequest, workerId, profileSha256);
        return rows.stream().findFirst();
    }

    private Optional<RequestRow> findLatestRequestForSnapshot(String workerId, UUID snapshotId) {
        var rows = db.query("""
                SELECT * FROM runtime_verification_request
                WHERE worker_id = ? AND snapshot_id = ?
                ORDER BY created_at DESC LIMIT 1
                """, this::mapRequest, workerId, snapshotId);
        return rows.stream().findFirst();
    }

    private boolean isWorkerOnline(RuntimeVerifierStore.WorkerView worker) {
        return worker.lastSeenAt() != null && worker.lastSeenAt().isAfter(clock.instant().minus(WORKER_ONLINE_WINDOW));
    }

    private static boolean isTerminal(String status) {
        return Set.of("SUCCEEDED", "FAILED", "INTERRUPTED", "EXPIRED").contains(status);
    }

    private static boolean isIdempotentReplay(RequestRow existing, String submittedStatus, ResultSubmission sub) {
        if (!existing.status().equals(submittedStatus)) return false;
        if ("SUCCEEDED".equals(submittedStatus)) {
            return existing.profileSha256() != null
                    && sub.profileSha256() != null
                    && existing.profileSha256().equalsIgnoreCase(sub.profileSha256().trim())
                    && existing.receiptSha256() != null
                    && sub.receiptSha256() != null
                    && existing.receiptSha256().equalsIgnoreCase(sub.receiptSha256().trim());
        }
        String safeCode = sanitizeCode(sub.code(), "FAILED".equals(submittedStatus) ? "VERIFICATION_FAILED" : "INTERRUPTED");
        return Objects.equals(existing.resultCode(), safeCode);
    }

    private static String sanitizeCode(String code, String fallback) {
        if (code == null || code.isBlank()) return fallback;
        String upper = code.trim().toUpperCase(Locale.ROOT);
        return upper.matches("[A-Z0-9_]{1,64}") ? upper : fallback;
    }

    private static String sanitizePhase(String phase) {
        if (phase == null || phase.isBlank()) return null;
        String normalized = phase.trim().toUpperCase(Locale.ROOT).replace('-', '_').replace(' ', '_');
        return normalized.matches("[A-Z0-9_]{1,64}") ? normalized : null;
    }

    private static String sanitizeFailureReason(String reason) {
        if (reason == null || reason.isBlank()) return null;
        String clean = reason.replaceAll("[\\r\\n\\t]+", " ").trim();
        if (clean.isEmpty()) return null;
        // Never persist bearer tokens, JWTs, PEM blocks, or key material in operator diagnostics.
        if (clean.contains("-----BEGIN") || clean.matches("(?i).*\\bbearer\\s+\\S+.*")
                || clean.matches(".*\\beyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}.*")) {
            return null;
        }
        return clean.length() > 200 ? clean.substring(0, 200) : clean;
    }

    private static String formatWorkerFailureDetail(String submittedStatus, String safeCode, String safePhase, String safeReason) {
        if ("INTERRUPTED".equals(submittedStatus)) {
            if (safePhase != null && safeReason != null) {
                return "Worker verification interrupted during " + safePhase + ": " + safeReason;
            }
            if (safePhase != null) {
                return "Worker verification interrupted during " + safePhase + ".";
            }
            return safeReason != null
                    ? "Worker verification interrupted: " + safeReason
                    : "Worker verification was interrupted before completion.";
        }
        if (safePhase != null && safeReason != null) {
            return "Worker verification failed during " + safePhase + ": " + safeReason;
        }
        if (safePhase != null) {
            return "Worker verification failed during " + safePhase + ".";
        }
        if (safeReason != null) {
            return "Worker verification failed: " + safeReason;
        }
        if ("VERIFICATION_FAILED".equals(safeCode)) {
            return "Worker runtime verification failed before producing a signed receipt. Check worker cluster reachability, private target route availability, and active egress policies on the verifier host.";
        }
        return "Worker runtime verification failed (" + safeCode + ").";
    }

    private static String sanitizeMessage(String message, String fallback) {
        if (message == null || message.isBlank()) return fallback;
        String clean = message.replaceAll("[\\r\\n\\t]+", " ").trim();
        return clean.length() > 300 ? clean.substring(0, 300) : clean;
    }

    private void audit(String actor, String action, String outcome) {
        String safeOutcome = outcome != null && outcome.length() > 32 ? outcome.substring(0, 32) : (outcome == null ? "SUCCESS" : outcome);
        db.update("INSERT INTO access_audit(actor,action,object_type,outcome) VALUES (?,?,?,?)",
                actor == null ? "system" : actor, action, "RUNTIME_VERIFICATION", safeOutcome);
    }

    private static String sha256Hex(byte[] bytes) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
        } catch (Exception impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private RequestRow mapRequest(ResultSet rs, int idx) throws SQLException {
        return new RequestRow(
                rs.getObject("id", UUID.class),
                rs.getString("worker_id"),
                rs.getString("runner_namespace"),
                rs.getObject("snapshot_id", UUID.class),
                rs.getObject("target_id", UUID.class),
                rs.getString("profile_sha256"),
                rs.getString("status"),
                rs.getInt("attempt_number"),
                rs.getString("trigger_source"),
                rs.getString("requested_by"),
                toInstant(rs.getObject("lease_expires_at", OffsetDateTime.class)),
                rs.getString("review_json"),
                rs.getString("result_code"),
                rs.getString("result_phase"),
                rs.getString("result_detail"),
                rs.getString("receipt_sha256"),
                rs.getObject("receipt_verification_id", UUID.class),
                rs.getString("receipt_issuer_key_id"),
                toInstant(rs.getObject("receipt_valid_until", OffsetDateTime.class)),
                rs.getObject("receipt_verified_nodes", Integer.class),
                toInstant(rs.getObject("created_at", OffsetDateTime.class)),
                toInstant(rs.getObject("claimed_at", OffsetDateTime.class)),
                toInstant(rs.getObject("completed_at", OffsetDateTime.class))
        );
    }

    private static Instant toInstant(OffsetDateTime odt) {
        return odt == null ? null : odt.toInstant();
    }

    private record LockCheck(RequestRow row, SubmissionOutcome immediateOutcome) {}
}
