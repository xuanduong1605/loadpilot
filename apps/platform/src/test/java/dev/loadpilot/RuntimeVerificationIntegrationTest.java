package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.experiments.*;
import dev.loadpilot.integrations.*;
import dev.loadpilot.integrations.k6.*;
import java.net.InetAddress;
import java.nio.file.*;
import java.security.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.*;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.ApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Primary;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

/**
 * Real PostgreSQL 16 + Spring Security + Ed25519 integration test for Automatic Signed Runtime
 * Verification (Worker/Controller API v1): enrollment, bearer auth, spoofing, coalescing,
 * occupied namespace deferral, trusted/untrusted signatures, cluster state drift, idempotent
 * retries, 410 expired/closed leases, newer-receipt CAS, and fail-closed -> READY admission.
 */
@SpringBootTest(properties = {
        "platform.username=admin",
        "platform.password=integration-test-password-123",
        "platform.execution.monitor-enabled=true",
        "platform.execution.runtime-policy-json={\"namespace\":\"loadpilot-runners\",\"imageDigest\":\"example.invalid/k6@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"serviceAccount\":\"loadpilot-runner\",\"runtimeClass\":\"sandboxed\",\"temporaryStorageMiB\":32}",
        "spring.datasource.url=${TEST_DATABASE_URL:jdbc:postgresql://127.0.0.1:5432/loadpilot_test}",
        "spring.datasource.username=${TEST_DATABASE_USER:loadpilot_test}",
        "spring.datasource.password=${TEST_DATABASE_PASSWORD}"
})
@AutoConfigureMockMvc
class RuntimeVerificationIntegrationTest {
    private static final String STATE_HASH = "a".repeat(64);
    private static final String VERIFIER_SHA = "e".repeat(64);
    private static final Path RECEIPT_DIR = createTempReceiptDir();
    private static final AtomicReference<String> LIVE_STATE = new AtomicReference<>(STATE_HASH);

    private static Path createTempReceiptDir() {
        try {
            return Files.createTempDirectory("lp-rv-it-receipts-");
        } catch (Exception ex) {
            throw new IllegalStateException(ex);
        }
    }

    @TestConfiguration(proxyBeanMethods = false)
    static class FixtureConfig {
        @Bean
        @Primary
        ExecutionDestinationPolicy fixtureDestinations() {
            return new ExecutionDestinationPolicy(
                    Map.of("https://fixture.invalid", List.of("192.0.2.10")),
                    h -> List.of(InetAddress.getByName("192.0.2.10")),
                    Duration.ofSeconds(2));
        }

        @Bean
        @Primary
        RuntimeAdmission liveSignedAdmission(RuntimeVerifierStore verifiers, ObjectMapper json) {
            KubernetesRuntimeState fakeState = mock(KubernetesRuntimeState.class);
            when(fakeState.read(any(), any())).thenAnswer(inv -> LIVE_STATE.get());
            return new SignedRuntimeAdmission(() -> {
                try {
                    Map<String, String> keys = verifiers.enabledTrustedKeys();
                    if (keys.isEmpty()) {
                        return SignedRuntimeAdmission.TrustLoad.failed("UNCONFIGURED", "No enrolled verifier workers.");
                    }
                    String keysJson = json.writeValueAsString(keys);
                    return SignedRuntimeAdmission.TrustLoad.ok(new SignedRuntimeEvidence(RECEIPT_DIR.toString(), keysJson, json, 900));
                } catch (Exception ex) {
                    return SignedRuntimeAdmission.TrustLoad.failed("TRUST_CONFIG_INVALID", ex.getMessage());
                }
            }, fakeState, Clock.systemUTC(), true);
        }
    }

    @Autowired ApplicationContext context;
    @Autowired MockMvc mvc;
    @Autowired JdbcTemplate db;
    @Autowired ObjectMapper json;
    @Autowired ExperimentSnapshots.Store snapshots;
    @Autowired RuntimeVerifierStore verifierStore;
    @Autowired RuntimeVerificationService verificationService;
    @Autowired RuntimeAdmission admission;
    @MockitoBean ExecutionClusterClients clients;
    @MockitoBean WorkerConnections workers;
    @MockitoBean RunStartSchedule startSchedule;
    @MockitoBean RunMonitorSchedule monitorSchedule;
    @MockitoBean RunPartialResultSchedule partialSchedule;
    @MockitoBean RuntimeVerificationSchedule verificationSchedule;

    private ExperimentSnapshotIntegrationTest helper;
    private final List<String> enrolledWorkerIds = new ArrayList<>();
    private final List<UUID> createdRunIds = new ArrayList<>();

    @BeforeEach
    void setup() {
        LIVE_STATE.set(STATE_HASH);
        helper = new ExperimentSnapshotIntegrationTest();
        context.getAutowireCapableBeanFactory().autowireBean(helper);
        when(workers.check(any())).thenReturn(new WorkerCredentialVerifier.Check(WorkerCredentialVerifier.State.READY));
    }

    @AfterEach
    void cleanup() {
        for (UUID runId : createdRunIds) {
            db.update("UPDATE experiment_run SET status='CANCELLED' WHERE id=?", runId);
            db.update("UPDATE experiment_start_workflow SET state='HALTED', reason='STOP_REQUESTED', lease_token=NULL, lease_until=NULL WHERE run_id=?", runId);
        }
        createdRunIds.clear();
        for (String wid : enrolledWorkerIds) {
            db.update("DELETE FROM runtime_verifier_worker WHERE worker_id = ?", wid);
        }
        enrolledWorkerIds.clear();
    }

    private static KeyPair generateEd25519() throws Exception {
        return KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
    }

    private static String spkiBase64(KeyPair kp) {
        return Base64.getEncoder().encodeToString(kp.getPublic().getEncoded());
    }

    private static String sha256Hex(byte[] bytes) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
    }

    private byte[] signValidEnvelope(K6PlanEnvelope.Prepared plan, String keyId, KeyPair signer, String stateHash, Instant validUntil) throws Exception {
        var body = json.readTree(plan.canonicalJson());
        var spec = body.path("job").path("spec").path("template").path("spec");
        int deadline = spec.path("activeDeadlineSeconds").asInt();
        int grace = spec.path("terminationGracePeriodSeconds").asInt();
        int timeout = body.path("requiredSourcePolicy").path("requestTimeoutMs").asInt();
        String image = body.path("policy").path("imageDigest").asText();
        Instant now = Instant.now().minusSeconds(1);
        var node = new SignedRuntimeEvidence.NodeProbe(
                "node-a", "node-uid-1", image, "b".repeat(64),
                now.minusMillis(400), now, now.minusMillis(200).toEpochMilli(),
                3, 3, 3, 3, 0,
                timeout, timeout, 3,
                108, 108, 1, 0,
                deadline, grace, now.minusSeconds(deadline), now, "DeadlineExceeded", 143);
        var report = new SignedRuntimeEvidence.Report(
                SignedRuntimeEvidence.VERSION, UUID.randomUUID(),
                SignedRuntimeEvidence.profile(plan, json), stateHash,
                now, validUntil, List.of(node));
        byte[] payload = json.writeValueAsBytes(report);
        var sig = Signature.getInstance("Ed25519");
        sig.initSign(signer.getPrivate());
        sig.update(payload);
        var envelope = new SignedRuntimeEvidence.Envelope(
                keyId,
                Base64.getEncoder().encodeToString(payload),
                Base64.getEncoder().encodeToString(sig.sign()));
        return json.writeValueAsBytes(envelope);
    }

    private RunIntents.Start createAuthorizedSnapshot() throws Exception {
        var request = helper.runRequest("export default function(){}", 60);
        UUID targetId = snapshots.get(request.snapshotId()).inputs().target().id();
        var binding = new ExecutionClusterClients.Binding(
                targetId, 1L, "https://worker.invalid:6443", List.of("127.0.0.1"),
                "loadpilot-runners",
                List.of("ACTIVATE", "METRICS", "PREPARE", "PROBE_READ", "READ", "RECOVER", "RUNTIME", "STOP"),
                "c".repeat(64));
        when(clients.binding(eq(targetId), eq("loadpilot-runners"))).thenReturn(binding);
        return request;
    }

    @Test
    @WithMockUser(username = "admin", roles = "OPERATOR")
    void endToEndAutomaticVerificationEnforcesAuthCoalescingSignaturesStateAndUnlocksReadiness() throws Exception {
        var startReq = createAuthorizedSnapshot();
        UUID snapshotId = startReq.snapshotId();
        UUID targetId = snapshots.get(snapshotId).inputs().target().id();
        String targetProject = snapshots.get(snapshotId).inputs().target().namespace();

        KeyPair workerKey = generateEd25519();
        KeyPair attackerKey = generateEd25519();
        String workerId = "wk-" + UUID.randomUUID().toString().substring(0, 8);
        String otherWorkerId = "wk-" + UUID.randomUUID().toString().substring(0, 8);
        String keyId = "key-" + workerId;
        String otherKeyId = "key-" + otherWorkerId;
        enrolledWorkerIds.add(workerId);
        enrolledWorkerIds.add(otherWorkerId);

        // 1. Enroll worker A via operator admin API (secure loopback) and receive one-time bearer token.
        String enrollBody = mvc.perform(post("/api/integrations/runtime-verifiers")
                        .with(csrf())
                        .contentType("application/json")
                        .content(json.writeValueAsString(Map.of(
                                "workerId", workerId,
                                "displayName", "Lab K3s Verifier",
                                "runnerNamespace", "loadpilot-runners",
                                "projectNamespace", targetProject,
                                "targetIds", List.of(targetId),
                                "issuerKeyId", keyId,
                                "publicKeySpkiB64", spkiBase64(workerKey),
                                "verifierSha256", VERIFIER_SHA))))
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.worker.workerId").value(workerId))
                .andExpect(jsonPath("$.bearerToken").isNotEmpty())
                .andReturn().getResponse().getContentAsString();
        String workerToken = json.readTree(enrollBody).path("bearerToken").asText();

        // Enroll worker B (for cross-worker spoofing tests).
        var otherEnrolled = verifierStore.enroll(new RuntimeVerifierStore.EnrollRequest(
                otherWorkerId, "Other Worker", "other-runners", targetProject, List.of(),
                otherKeyId, spkiBase64(attackerKey), VERIFIER_SHA), "admin");
        String otherToken = otherEnrolled.bearerToken();

        // Listing verifiers never leaks bearer token or hash.
        String listBody = mvc.perform(get("/api/integrations/runtime-verifiers"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        assertThat(listBody).doesNotContain(workerToken);

        // 2. Initial readiness is fail-closed (RUNTIME_EVIDENCE_MISSING).
        mvc.perform(get("/api/experiments/runs/start-readiness?snapshotId=" + snapshotId))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.gate").value("RUNTIME_EVIDENCE_MISSING"))
                .andExpect(jsonPath("$.runtimeEvidenceFailureKind").value("MISSING"));

        // 3. Operator triggers automatic verification twice -> coalesces to exact same requestId.
        String trigger1 = mvc.perform(post("/api/experiments/snapshots/" + snapshotId + "/runtime-verification")
                        .with(csrf())
                        .contentType("application/json")
                        .content("{\"auto\":true}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.enrolled").value(true))
                .andExpect(jsonPath("$.workerId").value(workerId))
                .andExpect(jsonPath("$.request.status").value("QUEUED"))
                .andReturn().getResponse().getContentAsString();
        String requestId1 = json.readTree(trigger1).path("request").path("id").asText();
        String profileSha = json.readTree(trigger1).path("profileSha256").asText();

        String trigger2 = mvc.perform(post("/api/experiments/snapshots/" + snapshotId + "/runtime-verification")
                        .with(csrf())
                        .contentType("application/json")
                        .content("{\"auto\":false}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.request.id").value(requestId1))
                .andReturn().getResponse().getContentAsString();
        assertThat(json.readTree(trigger2).path("request").path("status").asText()).isEqualTo("QUEUED");

        // 4. Worker API v1 auth & spoofing boundaries (stateless bearer auth, no operator session needed).
        mvc.perform(post("/api/workers/runtime-verification/v1/claim")
                        .contentType("application/json")
                        .content("{\"protocolVersion\":1,\"workerId\":\"" + workerId + "\",\"issuerKeyId\":\"" + keyId + "\",\"verifierSha256\":\"" + VERIFIER_SHA + "\"}"))
                .andExpect(status().isUnauthorized());

        // Worker B token spoofing Worker A identity -> 403.
        mvc.perform(post("/api/workers/runtime-verification/v1/claim")
                        .header("Authorization", "Bearer " + otherToken)
                        .contentType("application/json")
                        .content("{\"protocolVersion\":1,\"workerId\":\"" + workerId + "\",\"issuerKeyId\":\"" + keyId + "\",\"verifierSha256\":\"" + VERIFIER_SHA + "\"}"))
                .andExpect(status().isForbidden());

        // Wrong verifierSha256 -> 409.
        mvc.perform(post("/api/workers/runtime-verification/v1/claim")
                        .header("Authorization", "Bearer " + workerToken)
                        .contentType("application/json")
                        .content("{\"protocolVersion\":1,\"workerId\":\"" + workerId + "\",\"issuerKeyId\":\"" + keyId + "\",\"verifierSha256\":\"" + "f".repeat(64) + "\"}"))
                .andExpect(status().isConflict());

        // 5. Occupied worker namespace: insert an active experiment run -> claim defers with 204.
        UUID blockingRunId = UUID.randomUUID();
        createdRunIds.add(blockingRunId);
        db.update("""
                INSERT INTO experiment_run(id, snapshot_id, target_id, request_key, status, deadline_at, created_by)
                VALUES (?,?,?,?,'RUNNING',CURRENT_TIMESTAMP + INTERVAL '5 minutes','admin')
                """, blockingRunId, snapshotId, targetId, UUID.randomUUID());
        mvc.perform(post("/api/workers/runtime-verification/v1/claim")
                        .header("Authorization", "Bearer " + workerToken)
                        .contentType("application/json")
                        .content("{\"protocolVersion\":1,\"workerId\":\"" + workerId + "\",\"issuerKeyId\":\"" + keyId + "\",\"verifierSha256\":\"" + VERIFIER_SHA + "\"}"))
                .andExpect(status().isNoContent());

        // Clear blocking run so worker can claim.
        db.update("UPDATE experiment_run SET status='COMPLETED' WHERE id=?", blockingRunId);

        // 6. Claim lease -> 200 OK with protocolVersion=1, leaseExpiresAt >= 12m ahead, review & profileSha256.
        String claimBody = mvc.perform(post("/api/workers/runtime-verification/v1/claim")
                        .header("Authorization", "Bearer " + workerToken)
                        .contentType("application/json")
                        .content("{\"protocolVersion\":1,\"workerId\":\"" + workerId + "\",\"issuerKeyId\":\"" + keyId + "\",\"verifierSha256\":\"" + VERIFIER_SHA + "\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.protocolVersion").value(1))
                .andExpect(jsonPath("$.requestId").value(requestId1))
                .andExpect(jsonPath("$.profileSha256").value(profileSha))
                .andExpect(jsonPath("$.review.executionAvailable").value(false))
                .andReturn().getResponse().getContentAsString();
        var claimJson = json.readTree(claimBody);
        Instant leaseExpires = Instant.parse(claimJson.path("leaseExpiresAt").asText());
        assertThat(leaseExpires).isAfter(Instant.now().plus(Duration.ofMinutes(12)));
        var leasedPlan = json.treeToValue(claimJson.path("review").path("sourcePlan"), K6PlanEnvelope.Prepared.class);

        // Second claim while lease is VERIFYING returns 204.
        mvc.perform(post("/api/workers/runtime-verification/v1/claim")
                        .header("Authorization", "Bearer " + workerToken)
                        .contentType("application/json")
                        .content("{\"protocolVersion\":1,\"workerId\":\"" + workerId + "\",\"issuerKeyId\":\"" + keyId + "\",\"verifierSha256\":\"" + VERIFIER_SHA + "\"}"))
                .andExpect(status().isNoContent());

        // While VERIFYING, another worker cannot submit results for this lease -> 403.
        mvc.perform(put("/api/workers/runtime-verification/v1/leases/" + requestId1 + "/result")
                        .header("Authorization", "Bearer " + otherToken)
                        .contentType("application/json")
                        .content("{\"status\":\"FAILED\",\"code\":\"VERIFICATION_FAILED\"}"))
                .andExpect(status().isForbidden());

        // 7. Untrusted Ed25519 key signature -> rejected (422), lease marked FAILED, admission stays fail-closed.
        byte[] untrustedBytes = signValidEnvelope(leasedPlan, keyId, attackerKey, STATE_HASH, Instant.now().plusSeconds(800));
        mvc.perform(put("/api/workers/runtime-verification/v1/leases/" + requestId1 + "/result")
                        .header("Authorization", "Bearer " + workerToken)
                        .contentType("application/json")
                        .content(json.writeValueAsString(Map.of(
                                "status", "SUCCEEDED",
                                "profileSha256", profileSha,
                                "receiptBase64", Base64.getEncoder().encodeToString(untrustedBytes),
                                "receiptSha256", sha256Hex(untrustedBytes)))))
                .andExpect(status().isUnprocessableEntity())
                .andExpect(jsonPath("$.code").value("SIGNATURE_INVALID"));
        assertThat(Files.exists(RECEIPT_DIR.resolve(profileSha + ".json"))).isFalse();
        mvc.perform(get("/api/experiments/snapshots/" + snapshotId + "/runtime-verification"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.request.resultCode").value("SIGNATURE_INVALID"))
                .andExpect(jsonPath("$.request.resultPhase").value("RECEIPT_VALIDATION"));

        // 8. Enqueue fresh attempt, claim, test cluster state drift rejection (409), then succeed on clean attempt.
        String retry1 = mvc.perform(post("/api/experiments/snapshots/" + snapshotId + "/runtime-verification")
                        .with(csrf()).contentType("application/json").content("{\"force\":true}"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        String requestId2 = json.readTree(retry1).path("request").path("id").asText();
        assertThat(requestId2).isNotEqualTo(requestId1);

        String claim2 = mvc.perform(post("/api/workers/runtime-verification/v1/claim")
                        .header("Authorization", "Bearer " + workerToken)
                        .contentType("application/json")
                        .content("{\"protocolVersion\":1,\"workerId\":\"" + workerId + "\",\"issuerKeyId\":\"" + keyId + "\",\"verifierSha256\":\"" + VERIFIER_SHA + "\"}"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        var plan2 = json.treeToValue(json.readTree(claim2).path("review").path("sourcePlan"), K6PlanEnvelope.Prepared.class);

        // Simulate cluster runtime state drift during publication -> 409 RUNTIME_STATE_CHANGED, not published.
        LIVE_STATE.set("d".repeat(64));
        byte[] driftedBytes = signValidEnvelope(plan2, keyId, workerKey, STATE_HASH, Instant.now().plusSeconds(800));
        mvc.perform(put("/api/workers/runtime-verification/v1/leases/" + requestId2 + "/result")
                        .header("Authorization", "Bearer " + workerToken)
                        .contentType("application/json")
                        .content(json.writeValueAsString(Map.of(
                                "status", "SUCCEEDED",
                                "profileSha256", profileSha,
                                "receiptBase64", Base64.getEncoder().encodeToString(driftedBytes),
                                "receiptSha256", sha256Hex(driftedBytes)))))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("RUNTIME_STATE_CHANGED"));
        assertThat(Files.exists(RECEIPT_DIR.resolve(profileSha + ".json"))).isFalse();
        mvc.perform(get("/api/experiments/snapshots/" + snapshotId + "/runtime-verification"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.request.resultCode").value("RUNTIME_STATE_CHANGED"))
                .andExpect(jsonPath("$.request.resultPhase").value("CLUSTER_ADMISSION"));

        // 9. Restore matching state, enqueue attempt 3, claim, and publish valid signed receipt -> 200 OK & readiness READY!
        LIVE_STATE.set(STATE_HASH);
        String retry2 = mvc.perform(post("/api/experiments/snapshots/" + snapshotId + "/runtime-verification")
                        .with(csrf()).contentType("application/json").content("{\"force\":true}"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        String requestId3 = json.readTree(retry2).path("request").path("id").asText();

        String claim3 = mvc.perform(post("/api/workers/runtime-verification/v1/claim")
                        .header("Authorization", "Bearer " + workerToken)
                        .contentType("application/json")
                        .content("{\"protocolVersion\":1,\"workerId\":\"" + workerId + "\",\"issuerKeyId\":\"" + keyId + "\",\"verifierSha256\":\"" + VERIFIER_SHA + "\"}"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        var plan3 = json.treeToValue(json.readTree(claim3).path("review").path("sourcePlan"), K6PlanEnvelope.Prepared.class);

        Instant validUntil = Instant.now().plusSeconds(850);
        byte[] validBytes = signValidEnvelope(plan3, keyId, workerKey, STATE_HASH, validUntil);
        String validSha = sha256Hex(validBytes);
        String validSubmission = json.writeValueAsString(Map.of(
                "status", "SUCCEEDED",
                "profileSha256", profileSha,
                "receiptBase64", Base64.getEncoder().encodeToString(validBytes),
                "receiptSha256", validSha));

        mvc.perform(put("/api/workers/runtime-verification/v1/leases/" + requestId3 + "/result")
                        .header("Authorization", "Bearer " + workerToken)
                        .contentType("application/json")
                        .content(validSubmission))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value("VERIFIED"));

        assertThat(Files.exists(RECEIPT_DIR.resolve(profileSha + ".json"))).isTrue();

        // Idempotent duplicate of the exact same SUCCEEDED submission -> 200 OK.
        mvc.perform(put("/api/workers/runtime-verification/v1/leases/" + requestId3 + "/result")
                        .header("Authorization", "Bearer " + workerToken)
                        .contentType("application/json")
                        .content(validSubmission))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value("ACCEPTED_IDEMPOTENT"));

        // Conflicting submission on already-closed lease -> 410 Gone.
        mvc.perform(put("/api/workers/runtime-verification/v1/leases/" + requestId3 + "/result")
                        .header("Authorization", "Bearer " + workerToken)
                        .contentType("application/json")
                        .content("{\"status\":\"FAILED\",\"code\":\"VERIFICATION_FAILED\"}"))
                .andExpect(status().isGone());

        // Snapshot readiness now unlocks to READY with verified node count & validUntil!
        mvc.perform(get("/api/experiments/runs/start-readiness?snapshotId=" + snapshotId + "&repeat=true"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.gate").value("READY"))
                .andExpect(jsonPath("$.runtimeProfileSha256").value(profileSha))
                .andExpect(jsonPath("$.runtimeEvidenceVerifiedNodes").value(1));

        // 10. Expired lease returns 410 Gone and never overwrites the newer receipt.
        String force4 = mvc.perform(post("/api/experiments/snapshots/" + snapshotId + "/runtime-verification")
                        .with(csrf()).contentType("application/json").content("{\"force\":true}"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        String requestId4 = json.readTree(force4).path("request").path("id").asText();
        mvc.perform(post("/api/workers/runtime-verification/v1/claim")
                        .header("Authorization", "Bearer " + workerToken)
                        .contentType("application/json")
                        .content("{\"protocolVersion\":1,\"workerId\":\"" + workerId + "\",\"issuerKeyId\":\"" + keyId + "\",\"verifierSha256\":\"" + VERIFIER_SHA + "\"}"))
                .andExpect(status().isOk());

        // While lease 4 is active VERIFYING, readiness reports VERIFICATION_IN_PROGRESS so no regular run collides!
        mvc.perform(get("/api/experiments/runs/start-readiness?snapshotId=" + snapshotId + "&repeat=true"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.gate").value("RUNTIME_EVIDENCE_MISSING"))
                .andExpect(jsonPath("$.runtimeEvidenceFailureKind").value("VERIFICATION_IN_PROGRESS"));

        // Force lease 4 expiry in DB -> submitting result returns 410 Gone.
        db.update("UPDATE runtime_verification_request SET lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 minute' WHERE id = ?",
                UUID.fromString(requestId4));
        mvc.perform(put("/api/workers/runtime-verification/v1/leases/" + requestId4 + "/result")
                        .header("Authorization", "Bearer " + workerToken)
                        .contentType("application/json")
                        .content(validSubmission))
                .andExpect(status().isGone())
                .andExpect(jsonPath("$.code").value("LEASE_EXPIRED"));

        // Older validUntil never overwrites newer valid receipt on disk.
        byte[] olderBytes = signValidEnvelope(plan3, keyId, workerKey, STATE_HASH, validUntil.minusSeconds(200));
        var publishedOlder = admission.verifyAndPublish(plan3, olderBytes, keyId, workerKey.getPublic());
        assertThat(publishedOlder.installed()).isFalse();
        assertThat(Files.readAllBytes(RECEIPT_DIR.resolve(profileSha + ".json"))).isEqualTo(validBytes);

        // 11. Token rotation invalidates old token and enables new token immediately.
        String rotatedBody = mvc.perform(post("/api/integrations/runtime-verifiers/" + workerId + "/rotate-token").with(csrf()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.bearerToken").isNotEmpty())
                .andReturn().getResponse().getContentAsString();
        String rotatedToken = json.readTree(rotatedBody).path("bearerToken").asText();
        assertThat(rotatedToken).isNotEqualTo(workerToken);
        mvc.perform(post("/api/workers/runtime-verification/v1/claim")
                        .header("Authorization", "Bearer " + workerToken)
                        .contentType("application/json")
                        .content("{\"protocolVersion\":1,\"workerId\":\"" + workerId + "\",\"issuerKeyId\":\"" + keyId + "\",\"verifierSha256\":\"" + VERIFIER_SHA + "\"}"))
                .andExpect(status().isUnauthorized());
        mvc.perform(post("/api/workers/runtime-verification/v1/claim")
                        .header("Authorization", "Bearer " + rotatedToken)
                        .contentType("application/json")
                        .content("{\"protocolVersion\":1,\"workerId\":\"" + workerId + "\",\"issuerKeyId\":\"" + keyId + "\",\"verifierSha256\":\"" + VERIFIER_SHA + "\"}"))
                .andExpect(status().isNoContent());

        // 12. Worker-reported FAILED phase/reason is persisted cleanly, redacts token-like secrets,
        //     and preserves backward compatibility with bare VERIFICATION_FAILED submissions.
        String phaseRetry = mvc.perform(post("/api/experiments/snapshots/" + snapshotId + "/runtime-verification")
                        .with(csrf()).contentType("application/json").content("{\"force\":true}"))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString();
        String phaseReqId = json.readTree(phaseRetry).path("request").path("id").asText();
        mvc.perform(post("/api/workers/runtime-verification/v1/claim")
                        .header("Authorization", "Bearer " + rotatedToken)
                        .contentType("application/json")
                        .content("{\"protocolVersion\":1,\"workerId\":\"" + workerId + "\",\"issuerKeyId\":\"" + keyId + "\",\"verifierSha256\":\"" + VERIFIER_SHA + "\"}"))
                .andExpect(status().isOk());
        mvc.perform(put("/api/workers/runtime-verification/v1/leases/" + phaseReqId + "/result")
                        .header("Authorization", "Bearer " + rotatedToken)
                        .contentType("application/json")
                        .content(json.writeValueAsString(Map.of(
                                "status", "FAILED",
                                "code", "VERIFICATION_FAILED",
                                "phase", "target-reachability",
                                "reason", "Private target route timed out during canary check"))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value("VERIFICATION_FAILED"));
        mvc.perform(get("/api/experiments/snapshots/" + snapshotId + "/runtime-verification"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.request.status").value("FAILED"))
                .andExpect(jsonPath("$.request.resultPhase").value("TARGET_REACHABILITY"))
                .andExpect(jsonPath("$.request.resultDetail").value("Worker verification failed during TARGET_REACHABILITY: Private target route timed out during canary check"));

        // Token-like reason is redacted rather than persisted, while bare VERIFICATION_FAILED still yields bounded guidance.
        String secretRetry = mvc.perform(post("/api/experiments/snapshots/" + snapshotId + "/runtime-verification")
                        .with(csrf()).contentType("application/json").content("{\"force\":true}"))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString();
        String secretReqId = json.readTree(secretRetry).path("request").path("id").asText();
        mvc.perform(post("/api/workers/runtime-verification/v1/claim")
                        .header("Authorization", "Bearer " + rotatedToken)
                        .contentType("application/json")
                        .content("{\"protocolVersion\":1,\"workerId\":\"" + workerId + "\",\"issuerKeyId\":\"" + keyId + "\",\"verifierSha256\":\"" + VERIFIER_SHA + "\"}"))
                .andExpect(status().isOk());
        mvc.perform(put("/api/workers/runtime-verification/v1/leases/" + secretReqId + "/result")
                        .header("Authorization", "Bearer " + rotatedToken)
                        .contentType("application/json")
                        .content(json.writeValueAsString(Map.of(
                                "status", "FAILED",
                                "code", "VERIFICATION_FAILED",
                                "reason", "Upstream rejected Bearer secret-token-123"))))
                .andExpect(status().isOk());
        String statusAfterSecret = mvc.perform(get("/api/experiments/snapshots/" + snapshotId + "/runtime-verification"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.request.resultCode").value("VERIFICATION_FAILED"))
                .andReturn().getResponse().getContentAsString();
        assertThat(statusAfterSecret).doesNotContain("secret-token-123").doesNotContain("Bearer");
        assertThat(json.readTree(statusAfterSecret).path("request").path("resultDetail").asText())
                .contains("worker cluster reachability");
    }
}
