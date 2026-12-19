package dev.loadpilot.integrations.k6;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.integrations.ConnectionProblem;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.*;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import static java.nio.file.StandardOpenOption.*;

/**
 * Durable store for enrolled runtime-verification workers, scoped authorization,
 * hashed bearer tokens, and optional atomic trusted-key-file synchronization.
 */
@Service
public class RuntimeVerifierStore {
    private static final Logger log = LoggerFactory.getLogger(RuntimeVerifierStore.class);
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final TypeReference<List<UUID>> UUID_LIST = new TypeReference<>() {};

    public record EnrollRequest(
            @NotBlank @Pattern(regexp = "[A-Za-z0-9][A-Za-z0-9_-]{0,63}") String workerId,
            @NotBlank @Size(max = 120) String displayName,
            @NotBlank @Pattern(regexp = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?") String runnerNamespace,
            @Pattern(regexp = "|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?") String projectNamespace,
            List<UUID> targetIds,
            @NotBlank @Pattern(regexp = "[A-Za-z0-9_-]{1,64}") String issuerKeyId,
            @NotBlank @Size(max = 512) String publicKeySpkiB64,
            @NotBlank @Pattern(regexp = "[a-f0-9]{64}") String verifierSha256
    ) {}

    public record UpdateRequest(
            @NotBlank @Size(max = 120) String displayName,
            @NotBlank @Pattern(regexp = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?") String runnerNamespace,
            @Pattern(regexp = "|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?") String projectNamespace,
            List<UUID> targetIds,
            @NotBlank @Pattern(regexp = "[A-Za-z0-9_-]{1,64}") String issuerKeyId,
            @NotBlank @Size(max = 512) String publicKeySpkiB64,
            @NotBlank @Pattern(regexp = "[a-f0-9]{64}") String verifierSha256,
            boolean enabled
    ) {}

    public record WorkerView(
            String workerId,
            String displayName,
            String runnerNamespace,
            String projectNamespace,
            List<UUID> targetIds,
            String issuerKeyId,
            String publicKeySpkiB64,
            String verifierSha256,
            boolean enabled,
            long version,
            Instant lastSeenAt,
            String createdBy,
            Instant createdAt,
            Instant updatedAt
    ) {
        public boolean authorizes(UUID targetId, String targetProjectNamespace, String targetRunnerNamespace) {
            if (!enabled || targetId == null || !Objects.equals(runnerNamespace, targetRunnerNamespace)) return false;
            if (targetIds != null && !targetIds.isEmpty()) {
                return targetIds.contains(targetId);
            }
            return projectNamespace != null && !projectNamespace.isBlank()
                    && Objects.equals(projectNamespace, targetProjectNamespace);
        }
    }

    public record EnrolledResult(WorkerView worker, String bearerToken) {
        @Override public String toString() { return "EnrolledResult[worker=" + worker.workerId() + ", bearerToken=redacted]"; }
    }

    private final JdbcTemplate db;
    private final ObjectMapper json;
    private final String receiptDirectory;
    private final String keysFile;

    @Autowired
    public RuntimeVerifierStore(
            JdbcTemplate db,
            ObjectMapper json,
            @Value("${platform.execution.runtime-evidence-directory:}") String receiptDirectory,
            @Value("${platform.execution.runtime-evidence-keys-file:}") String keysFile) {
        this.db = db;
        this.json = json;
        this.receiptDirectory = receiptDirectory == null ? "" : receiptDirectory.trim();
        this.keysFile = keysFile == null ? "" : keysFile.trim();
    }

    @Transactional(readOnly = true)
    public List<WorkerView> list() {
        return db.query("SELECT * FROM runtime_verifier_worker ORDER BY created_at ASC, worker_id ASC", this::mapRow);
    }

    @Transactional(readOnly = true)
    public Optional<WorkerView> find(String workerId) {
        if (workerId == null || workerId.isBlank()) return Optional.empty();
        var rows = db.query("SELECT * FROM runtime_verifier_worker WHERE worker_id = ?", this::mapRow, workerId);
        return rows.stream().findFirst();
    }

    @Transactional(readOnly = true)
    public Optional<WorkerView> authenticateBearer(String rawToken) {
        if (rawToken == null || rawToken.isBlank() || rawToken.length() > 256) return Optional.empty();
        String hash = sha256Hex(rawToken.trim());
        var rows = db.query(
                "SELECT * FROM runtime_verifier_worker WHERE token_hash = ? AND enabled = TRUE",
                this::mapRow, hash);
        return rows.stream().findFirst();
    }

    @Transactional(readOnly = true)
    public Optional<WorkerView> findAuthorizedWorker(UUID targetId, String targetProjectNamespace, String runnerNamespace) {
        if (targetId == null || runnerNamespace == null || runnerNamespace.isBlank()) return Optional.empty();
        var candidates = db.query(
                "SELECT * FROM runtime_verifier_worker WHERE runner_namespace = ? AND enabled = TRUE ORDER BY created_at ASC, worker_id ASC",
                this::mapRow, runnerNamespace);
        // Prefer explicit targetId grant over project-level grant when both exist.
        for (var worker : candidates) {
            if (!worker.targetIds().isEmpty() && worker.targetIds().contains(targetId)) {
                return Optional.of(worker);
            }
        }
        for (var worker : candidates) {
            if (worker.authorizes(targetId, targetProjectNamespace, runnerNamespace)) {
                return Optional.of(worker);
            }
        }
        return Optional.empty();
    }

    @Transactional(readOnly = true)
    public Map<String, String> enabledTrustedKeys() {
        var rows = db.query(
                "SELECT issuer_key_id, public_key_spki_b64 FROM runtime_verifier_worker WHERE enabled = TRUE ORDER BY issuer_key_id ASC",
                (rs, idx) -> Map.entry(rs.getString("issuer_key_id"), rs.getString("public_key_spki_b64")));
        Map<String, String> map = new LinkedHashMap<>();
        for (var entry : rows) {
            map.put(entry.getKey(), entry.getValue());
        }
        return Collections.unmodifiableMap(map);
    }

    @Transactional
    public EnrolledResult enroll(EnrollRequest req, String actor) {
        validateScopeAndKey(req.workerId(), req.displayName(), req.runnerNamespace(), req.projectNamespace(),
                req.targetIds(), req.issuerKeyId(), req.publicKeySpkiB64(), req.verifierSha256());
        List<UUID> targets = normalizeTargetIds(req.targetIds());
        String project = normalizeProject(req.projectNamespace());
        int activeCount = countEnabledWorkersExcluding(null);
        if (activeCount >= SignedRuntimeEvidence.MAX_TRUSTED_KEYS) {
            throw new ConnectionProblem(409, "KEY_COUNT_EXCEEDED",
                    "Maximum of " + SignedRuntimeEvidence.MAX_TRUSTED_KEYS + " enabled verifier keys reached. Disable or remove an unused worker first.");
        }
        String token = generateBearerToken();
        String tokenHash = sha256Hex(token);
        try {
            db.update("""
                    INSERT INTO runtime_verifier_worker(
                        worker_id, display_name, runner_namespace, project_namespace, target_ids_json,
                        issuer_key_id, public_key_spki_b64, verifier_sha256, token_hash, enabled, created_by
                    ) VALUES (?,?,?,?,?,?,?,?,?,TRUE,?)
                    """,
                    req.workerId().trim(), req.displayName().trim(), req.runnerNamespace().trim(),
                    project, writeUuidList(targets),
                    req.issuerKeyId().trim(), req.publicKeySpkiB64().trim(), req.verifierSha256().trim().toLowerCase(Locale.ROOT),
                    tokenHash, actor);
        } catch (DuplicateKeyException dup) {
            throw new ConnectionProblem(409, "VERIFIER_CONFLICT",
                    "A runtime verifier with this workerId or issuerKeyId is already enrolled.");
        }
        audit(actor, "RUNTIME_VERIFIER_ENROLLED", req.workerId().trim());
        syncKeysFileIfConfigured(Set.of());
        return new EnrolledResult(find(req.workerId().trim()).orElseThrow(), token);
    }

    @Transactional
    public WorkerView update(String workerId, UpdateRequest req, String actor) {
        var existing = find(workerId).orElseThrow(() -> new ConnectionProblem(404, "VERIFIER_NOT_FOUND", "Runtime verifier worker not found."));
        validateScopeAndKey(workerId, req.displayName(), req.runnerNamespace(), req.projectNamespace(),
                req.targetIds(), req.issuerKeyId(), req.publicKeySpkiB64(), req.verifierSha256());
        if (req.enabled() && !existing.enabled()) {
            int activeCount = countEnabledWorkersExcluding(workerId);
            if (activeCount >= SignedRuntimeEvidence.MAX_TRUSTED_KEYS) {
                throw new ConnectionProblem(409, "KEY_COUNT_EXCEEDED",
                        "Maximum of " + SignedRuntimeEvidence.MAX_TRUSTED_KEYS + " enabled verifier keys reached.");
            }
        }
        List<UUID> targets = normalizeTargetIds(req.targetIds());
        String project = normalizeProject(req.projectNamespace());
        try {
            db.update("""
                    UPDATE runtime_verifier_worker
                    SET display_name=?, runner_namespace=?, project_namespace=?, target_ids_json=?,
                        issuer_key_id=?, public_key_spki_b64=?, verifier_sha256=?, enabled=?,
                        version=version+1, updated_at=CURRENT_TIMESTAMP
                    WHERE worker_id=?
                    """,
                    req.displayName().trim(), req.runnerNamespace().trim(), project, writeUuidList(targets),
                    req.issuerKeyId().trim(), req.publicKeySpkiB64().trim(), req.verifierSha256().trim().toLowerCase(Locale.ROOT),
                    req.enabled(), workerId);
        } catch (DuplicateKeyException dup) {
            throw new ConnectionProblem(409, "VERIFIER_CONFLICT",
                    "Another runtime verifier already uses this issuerKeyId.");
        }
        if (!req.enabled()) {
            db.update("""
                    UPDATE runtime_verification_request
                    SET status='EXPIRED', result_code='WORKER_DISABLED',
                        result_detail='Enrolled verifier worker was disabled.',
                        completed_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP
                    WHERE worker_id=? AND status IN ('QUEUED','VERIFYING')
                    """, workerId);
        }
        audit(actor, "RUNTIME_VERIFIER_UPDATED", workerId);
        Set<String> removedKeys = new HashSet<>();
        if (!req.enabled() || !existing.issuerKeyId().equals(req.issuerKeyId().trim())) {
            removedKeys.add(existing.issuerKeyId());
        }
        syncKeysFileIfConfigured(removedKeys);
        return find(workerId).orElseThrow();
    }

    @Transactional
    public EnrolledResult rotateToken(String workerId, String actor) {
        find(workerId).orElseThrow(() -> new ConnectionProblem(404, "VERIFIER_NOT_FOUND", "Runtime verifier worker not found."));
        String token = generateBearerToken();
        db.update("""
                UPDATE runtime_verifier_worker
                SET token_hash=?, version=version+1, updated_at=CURRENT_TIMESTAMP
                WHERE worker_id=?
                """, sha256Hex(token), workerId);
        audit(actor, "RUNTIME_VERIFIER_TOKEN_ROTATED", workerId);
        return new EnrolledResult(find(workerId).orElseThrow(), token);
    }

    @Transactional
    public void remove(String workerId, String actor) {
        var existing = find(workerId).orElseThrow(() -> new ConnectionProblem(404, "VERIFIER_NOT_FOUND", "Runtime verifier worker not found."));
        db.update("DELETE FROM runtime_verifier_worker WHERE worker_id = ?", workerId);
        audit(actor, "RUNTIME_VERIFIER_REMOVED", workerId);
        syncKeysFileIfConfigured(Set.of(existing.issuerKeyId()));
    }

    @Transactional
    public void recordHeartbeat(String workerId) {
        db.update("UPDATE runtime_verifier_worker SET last_seen_at = CURRENT_TIMESTAMP WHERE worker_id = ?", workerId);
    }

    private int countEnabledWorkersExcluding(String excludedWorkerId) {
        Integer count = excludedWorkerId == null
                ? db.queryForObject("SELECT COUNT(*) FROM runtime_verifier_worker WHERE enabled = TRUE", Integer.class)
                : db.queryForObject("SELECT COUNT(*) FROM runtime_verifier_worker WHERE enabled = TRUE AND worker_id <> ?", Integer.class, excludedWorkerId);
        return count == null ? 0 : count;
    }

    /**
     * When EXECUTION_RUNTIME_EVIDENCE_KEYS_FILE is configured, atomically merges enabled enrolled worker
     * public keys into the file while preserving any manually registered keys (strictly <= MAX_TRUSTED_KEYS).
     */
    void syncKeysFileIfConfigured(Set<String> revokedKeyIds) {
        if (keysFile.isBlank()) return;
        Path path = Path.of(keysFile);
        if (!path.isAbsolute()) return;
        if (!receiptDirectory.isBlank() && path.normalize().startsWith(Path.of(receiptDirectory).toAbsolutePath().normalize())) {
            log.warn("runtime_verifier_keys_file_sync_skipped reason=inside_receipt_directory");
            return;
        }
        try {
            if (Files.exists(path, LinkOption.NOFOLLOW_LINKS) && Files.isSymbolicLink(path)) {
                log.warn("runtime_verifier_keys_file_sync_skipped reason=symlink");
                return;
            }
            Map<String, String> merged = new TreeMap<>();
            if (Files.exists(path, LinkOption.NOFOLLOW_LINKS) && Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)) {
                byte[] existingBytes;
                try (var in = Files.newInputStream(path, LinkOption.NOFOLLOW_LINKS)) {
                    existingBytes = in.readNBytes(SignedRuntimeEvidence.MAX_KEYS_BYTES + 1);
                }
                if (existingBytes.length <= SignedRuntimeEvidence.MAX_KEYS_BYTES) {
                    String content = new String(existingBytes, StandardCharsets.UTF_8);
                    if (SignedRuntimeEvidence.validateKeysJson(content, json).valid()) {
                        Map<String, String> fileMap = json.readValue(content, new TypeReference<>() {});
                        merged.putAll(fileMap);
                    }
                }
            }
            if (revokedKeyIds != null) {
                for (String revoked : revokedKeyIds) {
                    merged.remove(revoked);
                }
            }
            // Add enabled DB keys (never exceeding MAX_TRUSTED_KEYS).
            Map<String, String> enrolled = enabledTrustedKeys();
            for (var entry : enrolled.entrySet()) {
                merged.put(entry.getKey(), entry.getValue());
            }
            String serialized = json.writerWithDefaultPrettyPrinter().writeValueAsString(merged);
            if (!merged.isEmpty()) {
                var validation = SignedRuntimeEvidence.validateKeysJson(serialized, json);
                if (!validation.valid()) {
                    log.warn("runtime_verifier_keys_file_sync_rejected code={}", validation.code());
                    return;
                }
            }
            Path parent = path.toAbsolutePath().normalize().getParent();
            if (parent != null) Files.createDirectories(parent);
            Path tmp = Files.createTempFile(parent, ".trusted-keys-", ".tmp");
            try {
                byte[] outBytes = serialized.getBytes(StandardCharsets.UTF_8);
                try (var ch = FileChannel.open(tmp, WRITE, LinkOption.NOFOLLOW_LINKS)) {
                    ByteBuffer buf = ByteBuffer.wrap(outBytes);
                    while (buf.hasRemaining()) ch.write(buf);
                    ch.force(true);
                }
                Files.move(tmp, path, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            } finally {
                Files.deleteIfExists(tmp);
            }
        } catch (IOException | RuntimeException ex) {
            log.warn("runtime_verifier_keys_file_sync_failed exception={}", ex.getClass().getSimpleName());
        }
    }

    private void validateScopeAndKey(
            String workerId, String displayName, String runnerNamespace, String projectNamespace,
            List<UUID> targetIds, String issuerKeyId, String publicKeySpkiB64, String verifierSha256) {
        if (workerId == null || !workerId.trim().matches("[A-Za-z0-9][A-Za-z0-9_-]{0,63}")) {
            throw new ConnectionProblem(400, "INVALID_WORKER_ID", "Worker ID must be 1-64 characters matching [A-Za-z0-9_-].");
        }
        if (displayName == null || displayName.isBlank() || displayName.trim().length() > 120) {
            throw new ConnectionProblem(400, "INVALID_DISPLAY_NAME", "Provide a worker display name up to 120 characters.");
        }
        if (runnerNamespace == null || !runnerNamespace.trim().matches("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")) {
            throw new ConnectionProblem(400, "INVALID_NAMESPACE", "Runner namespace must be a valid Kubernetes DNS label.");
        }
        String project = normalizeProject(projectNamespace);
        List<UUID> targets = normalizeTargetIds(targetIds);
        if (project == null && targets.isEmpty()) {
            throw new ConnectionProblem(400, "SCOPE_REQUIRED",
                    "Specify either a project namespace or one or more authorized target IDs for this verifier worker.");
        }
        if (project != null && !project.matches("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")) {
            throw new ConnectionProblem(400, "INVALID_PROJECT", "Project namespace must be a valid Kubernetes DNS label.");
        }
        if (issuerKeyId == null || !issuerKeyId.trim().matches("[A-Za-z0-9_-]{1,64}")) {
            throw new ConnectionProblem(400, "KEY_ID_INVALID", "Issuer key ID must be 1-64 characters matching [A-Za-z0-9_-].");
        }
        try {
            SignedRuntimeEvidence.parseEd25519PublicKey(publicKeySpkiB64);
        } catch (IllegalArgumentException invalid) {
            throw new ConnectionProblem(400, "KEY_ENCODING_INVALID", invalid.getMessage());
        }
        if (verifierSha256 == null || !verifierSha256.trim().toLowerCase(Locale.ROOT).matches("[a-f0-9]{64}")) {
            throw new ConnectionProblem(400, "INVALID_VERIFIER_SHA256", "Approved verifier artifact SHA-256 must be 64 lowercase hex characters.");
        }
    }

    private static String normalizeProject(String projectNamespace) {
        if (projectNamespace == null || projectNamespace.isBlank()) return null;
        return projectNamespace.trim();
    }

    private static List<UUID> normalizeTargetIds(List<UUID> targetIds) {
        if (targetIds == null || targetIds.isEmpty()) return List.of();
        return targetIds.stream().filter(Objects::nonNull).distinct().toList();
    }

    private String writeUuidList(List<UUID> ids) {
        try {
            return json.writeValueAsString(ids);
        } catch (Exception ex) {
            throw new IllegalStateException("Failed to serialize target IDs.", ex);
        }
    }

    private List<UUID> readUuidList(String raw) {
        if (raw == null || raw.isBlank()) return List.of();
        try {
            return List.copyOf(json.readValue(raw, UUID_LIST));
        } catch (Exception ex) {
            return List.of();
        }
    }

    private WorkerView mapRow(java.sql.ResultSet rs, int idx) throws java.sql.SQLException {
        OffsetDateTime lastSeen = rs.getObject("last_seen_at", OffsetDateTime.class);
        OffsetDateTime created = rs.getObject("created_at", OffsetDateTime.class);
        OffsetDateTime updated = rs.getObject("updated_at", OffsetDateTime.class);
        return new WorkerView(
                rs.getString("worker_id"),
                rs.getString("display_name"),
                rs.getString("runner_namespace"),
                rs.getString("project_namespace"),
                readUuidList(rs.getString("target_ids_json")),
                rs.getString("issuer_key_id"),
                rs.getString("public_key_spki_b64"),
                rs.getString("verifier_sha256"),
                rs.getBoolean("enabled"),
                rs.getLong("version"),
                lastSeen == null ? null : lastSeen.toInstant(),
                rs.getString("created_by"),
                created == null ? null : created.toInstant(),
                updated == null ? null : updated.toInstant()
        );
    }

    private void audit(String actor, String action, String subject) {
        db.update("INSERT INTO access_audit(actor,action,object_type,outcome) VALUES (?,?,?,?)",
                actor == null ? "system" : actor, action, "RUNTIME_VERIFIER", "SUCCESS");
    }

    public static String generateBearerToken() {
        byte[] bytes = new byte[32];
        RANDOM.nextBytes(bytes);
        return "lpv1_" + Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    public static String sha256Hex(String value) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception impossible) {
            throw new IllegalStateException(impossible);
        }
    }
}
