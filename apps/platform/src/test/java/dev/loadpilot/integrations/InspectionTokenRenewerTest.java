package dev.loadpilot.integrations;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpsConfigurator;
import com.sun.net.httpserver.HttpsServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicReference;
import okhttp3.tls.HandshakeCertificates;
import okhttp3.tls.HeldCertificate;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/**
 * Deterministic unit & real TLS protocol tests covering B02 (exact expiry boundaries, multi-cycle),
 * B04 (full renewal fault matrix & backoff), B06 (verify/enroll migration), and W03 (credential isolation).
 */
class InspectionTokenRenewerTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Instant T0 = Instant.parse("2026-12-21T10:00:00Z");
    private static final String NS = "lp-acceptance";
    private static final String SA_NAME = "loadpilot-reader";
    private static final String SA_USER = "system:serviceaccount:" + NS + ":" + SA_NAME;
    private static final String SA_UID = "inspection-uid-001";

    @Test
    void respectsExactExpiryBoundariesAndCompletesTwoConsecutiveRenewalCycles() throws Exception {
        // Token 1 expires at T0 + 25m (not due when lead=18m at T0; due at T0 + 8m)
        Instant exp1 = T0.plusSeconds(1500);
        Instant exp2 = T0.plusSeconds(4200);
        Instant exp3 = T0.plusSeconds(7200);
        String tok1 = jwt(exp1, "gen-1");
        String tok2 = jwt(exp2, "gen-2");
        String tok3 = jwt(exp3, "gen-3");

        try (var fixture = new Fixture()) {
            fixture.registerToken(tok1, SA_USER, SA_UID, true);
            fixture.registerToken(tok2, SA_USER, SA_UID, true);
            fixture.registerToken(tok3, SA_USER, SA_UID, true);
            fixture.mint(tok1, tok2, exp2);
            fixture.mint(tok2, tok3, exp3);

            var mutableNow = new AtomicReference<>(T0);
            Clock controlledClock = new Clock() {
                @Override public ZoneOffset getZone() { return ZoneOffset.UTC; }
                @Override public Clock withZone(java.time.ZoneId zone) { return this; }
                @Override public Instant instant() { return mutableNow.get(); }
            };

            var policy = new EndpointPolicy(fixture.origin, "127.0.0.1");
            var verifier = new InspectionCredentialVerifier(policy, JSON);
            var cipher = mock(SecretCipher.class);
            when(cipher.available()).thenReturn(true);
            var connections = mock(ConnectionStore.class);
            when(connections.listRenewableInspections()).thenReturn(List.of());
            var projects = mock(ProjectStore.class);

            var renewer = new InspectionTokenRenewer(
                    connections, projects, policy, verifier, cipher, JSON,
                    controlledClock, true, 1080, 3600); // 18m lead

            // Before renewal window (25m remaining > 18m lead): MUST NOT renew!
            when(projects.listRenewableInspections()).thenReturn(List.of(
                    new ProjectStore.RenewableProjectInspection(
                            NS, 1, 1, fixture.origin, fixture.ca, SA_USER, SA_UID, NS, tok1, exp1, "READY", null, 0)));
            var beforeDue = renewer.renewDueTokens();
            assertThat(beforeDue).isEqualTo(new InspectionTokenRenewer.SweepSummary(1, 0, 1, 0, 0, 0));
            assertThat(fixture.tokenRequestPaths).isEmpty();

            // Advance into renewal window (17m remaining <= 18m lead): cycle 1 commits v2, keeps rev 1!
            mutableNow.set(T0.plusSeconds(480));
            when(projects.applyRenewedInspectionToken(
                    eq(NS), eq(1L), eq(1L), eq(fixture.origin), eq(fixture.ca),
                    eq(SA_USER), eq(SA_UID), eq(NS), eq(tok2), eq(exp2), any(),
                    eq(InspectionTokenRenewer.SYSTEM_ACTOR), eq("PROJECT_INSPECTION_AUTO_RENEWED")))
                    .thenReturn(true);
            var cycle1 = renewer.renewDueTokens();
            assertThat(cycle1).isEqualTo(new InspectionTokenRenewer.SweepSummary(1, 1, 0, 0, 0, 0));
            assertThat(fixture.tokenRequestPaths).containsExactly("/api/v1/namespaces/" + NS + "/serviceaccounts/" + SA_NAME + "/token");

            // Advance PAST old token's expiry (exp1 + 60s) into cycle 2 window (exp2 - 600s): cycle 2 succeeds using tok2!
            mutableNow.set(exp2.minusSeconds(600));
            when(projects.listRenewableInspections()).thenReturn(List.of(
                    new ProjectStore.RenewableProjectInspection(
                            NS, 1, 2, fixture.origin, fixture.ca, SA_USER, SA_UID, NS, tok2, exp2, "READY", null, 0)));
            when(projects.applyRenewedInspectionToken(
                    eq(NS), eq(2L), eq(1L), eq(fixture.origin), eq(fixture.ca),
                    eq(SA_USER), eq(SA_UID), eq(NS), eq(tok3), eq(exp3), any(),
                    eq(InspectionTokenRenewer.SYSTEM_ACTOR), eq("PROJECT_INSPECTION_AUTO_RENEWED")))
                    .thenReturn(true);
            var cycle2 = renewer.renewDueTokens();
            assertThat(cycle2).isEqualTo(new InspectionTokenRenewer.SweepSummary(1, 1, 0, 0, 0, 0));
        }
    }

    @Test
    void faultMatrixCovers5xx429401403MalformedIdentityMismatchTlsRedirectAndBackoff() throws Exception {
        Instant dueExp = T0.plusSeconds(600);
        Instant nextExp = T0.plusSeconds(3600);
        String t500 = jwt(dueExp, "tok-500");
        String t429 = jwt(dueExp, "tok-429");
        String t401 = jwt(dueExp, "tok-401");
        String t403 = jwt(dueExp, "tok-403");
        String tRedirect = jwt(dueExp, "tok-302");
        String tMalformed = jwt(dueExp, "tok-malformed");
        String tMismatch = jwt(dueExp, "tok-mismatch");
        String badUidToken = jwt(nextExp, "tok-bad-uid");
        String expiredTok = jwt(T0.minusSeconds(120), "tok-expired");

        try (var fixture = new Fixture()) {
            fixture.statusOverrides.put(t500, 503);
            fixture.statusOverrides.put(t429, 429);
            fixture.statusOverrides.put(t401, 401);
            fixture.statusOverrides.put(t403, 403);
            fixture.statusOverrides.put(tRedirect, 302);
            fixture.rawBodyOverrides.put(tMalformed, "{\"status\":{\"token\":\"not valid spaces\"}}");
            fixture.mint(tMismatch, badUidToken, nextExp);
            fixture.registerToken(badUidToken, SA_USER, "different-uid-999", true);

            Clock fixed = Clock.fixed(T0, ZoneOffset.UTC);
            var policy = new EndpointPolicy(fixture.origin, "127.0.0.1");
            var verifier = new InspectionCredentialVerifier(policy, JSON);
            var cipher = mock(SecretCipher.class);
            when(cipher.available()).thenReturn(true);
            var connections = mock(ConnectionStore.class);
            var projects = mock(ProjectStore.class);
            when(projects.recordInspectionRenewalStatus(anyString(), anyLong(), anyLong(),
                    anyString(), any(), any(), any(), anyInt(), any(), any(), any())).thenReturn(true);

            var renewer = new InspectionTokenRenewer(
                    connections, projects, policy, verifier, cipher, JSON, fixed, true, 1800, 3600);

            // 1. HTTP 503 -> RECONNECTING with bounded retry, credential kept
            stubProject(projects, fixture, t500, dueExp);
            var r503 = renewer.renewProjectNow(NS, "admin");
            assertThat(r503.renewed()).isFalse();
            assertThat(r503.state()).isEqualTo("UNREACHABLE");
            assertThat(r503.renewalStatus()).isEqualTo("RECONNECTING");
            assertThat(r503.toString()).doesNotContain(t500);

            // 2. HTTP 429 with Retry-After -> RECONNECTING, backoff >= Retry-After
            stubProject(projects, fixture, t429, dueExp);
            var r429 = renewer.renewProjectNow(NS, "admin");
            assertThat(r429.state()).isEqualTo("BUSY");
            assertThat(r429.renewalStatus()).isEqualTo("RECONNECTING");
            assertThat(InspectionTokenRenewer.nextBackoffSeconds(1, 90, dueExp, T0)).isEqualTo(90L);

            // 3. HTTP 401 -> ACTION_REQUIRED (no retry storm on subsequent scheduled sweeps!)
            stubProject(projects, fixture, t401, dueExp);
            var r401 = renewer.renewProjectNow(NS, "admin");
            assertThat(r401.state()).isEqualTo("AUTHENTICATION_FAILED");
            int reqCountBefore = fixture.tokenRequestPaths.size();
            when(projects.listRenewableInspections()).thenReturn(List.of(
                    new ProjectStore.RenewableProjectInspection(
                            NS, 1, 1, fixture.origin, fixture.ca, SA_USER, SA_UID, NS, t401, dueExp, "ACTION_REQUIRED", null, 1)));
            when(connections.listRenewableInspections()).thenReturn(List.of());
            var afterActionRequired = renewer.renewDueTokens();
            assertThat(afterActionRequired.actionRequired()).isEqualTo(1);
            assertThat(fixture.tokenRequestPaths.size()).isEqualTo(reqCountBefore);
            assertThat(r401.renewalStatus()).isEqualTo("ACTION_REQUIRED");

            // 4. Already expired -> ACTION_REQUIRED without contacting cluster
            stubProject(projects, fixture, expiredTok, T0.minusSeconds(120));
            var rExpired = renewer.renewProjectNow(NS, "admin");
            assertThat(rExpired.state()).isEqualTo("AUTHENTICATION_FAILED");
            assertThat(rExpired.renewalStatus()).isEqualTo("ACTION_REQUIRED");

            // 5. HTTP 403 on TokenRequest -> PERMISSION_DENIED retaining read access
            stubProject(projects, fixture, t403, dueExp);
            var r403 = renewer.renewProjectNow(NS, "admin");
            assertThat(r403.state()).isEqualTo("RENEWAL_PERMISSION_DENIED");
            assertThat(r403.renewalStatus()).isEqualTo("PERMISSION_DENIED");
            assertThat(r403.message()).contains("serviceaccounts/token", SA_NAME, "Read-only inspection continues");

            // 6. Redirect 302 -> SCOPE_DENIED / ACTION_REQUIRED
            stubProject(projects, fixture, tRedirect, dueExp);
            var r302 = renewer.renewProjectNow(NS, "admin");
            assertThat(r302.state()).isEqualTo("SCOPE_DENIED");
            assertThat(r302.renewalStatus()).isEqualTo("ACTION_REQUIRED");

            // 7. Malformed replacement token -> candidate rejected, existing credential retained
            stubProject(projects, fixture, tMalformed, dueExp);
            var rMalformed = renewer.renewProjectNow(NS, "admin");
            assertThat(rMalformed.state()).isEqualTo("INVALID_RESPONSE");
            assertThat(rMalformed.renewed()).isFalse();

            // 8. Identity UID mismatch -> IDENTITY_MISMATCH / ACTION_REQUIRED
            stubProject(projects, fixture, tMismatch, dueExp);
            var rMismatch = renewer.renewProjectNow(NS, "admin");
            assertThat(rMismatch.state()).isEqualTo("IDENTITY_MISMATCH");
            assertThat(rMismatch.renewalStatus()).isEqualTo("ACTION_REQUIRED");
            assertThat(rMismatch.toString()).doesNotContain(badUidToken);

            // 9. TLS CA mismatch -> TLS_FAILED / ACTION_REQUIRED
            when(projects.findRenewableInspection(NS)).thenReturn(new ProjectStore.RenewableProjectInspection(
                    NS, 1, 1, fixture.origin, "", SA_USER, SA_UID, NS, t500, dueExp, "READY", null, 0));
            var rTls = renewer.renewProjectNow(NS, "admin");
            assertThat(rTls.state()).isEqualTo("TLS_FAILED");
            assertThat(rTls.renewalStatus()).isEqualTo("ACTION_REQUIRED");

            // Never committed any bad replacement
            verify(projects, never()).applyRenewedInspectionToken(
                    anyString(), anyLong(), anyLong(), anyString(), anyString(),
                    anyString(), anyString(), anyString(), anyString(), any(), any(), anyString(), anyString());
        }
    }

    @Test
    void enforcesWorkerVsInspectionCredentialIsolationAndEnrollmentChecks() throws Exception {
        String inspectionToken = jwt(T0.plusSeconds(3600), "inspect-sa");
        String workerOnlyToken = jwt(T0.plusSeconds(3600), "worker-sa");
        String noRenewToken = jwt(T0.plusSeconds(3600), "no-renew-sa");

        try (var fixture = new Fixture()) {
            fixture.registerToken(inspectionToken, SA_USER, SA_UID, true);
            fixture.registerToken(noRenewToken, SA_USER, SA_UID, false);
            fixture.registerWorkerOnlyToken(workerOnlyToken, "system:serviceaccount:loadpilot-runners:k6-runner", "worker-uid-1");

            var policy = new EndpointPolicy(fixture.origin, "127.0.0.1");
            var inspectionVerifier = new InspectionCredentialVerifier(policy, JSON);
            var workerVerifier = new WorkerCredentialVerifier(policy, JSON);

            // W03: Inspection SA passes inspection verification, FAILS worker verification
            var inspectId = inspectionVerifier.verify(fixture.origin, fixture.ca, inspectionToken, NS);
            assertThat(inspectId.selfRenewable()).isTrue();
            assertThat(inspectId.accountUid()).isEqualTo(SA_UID);
            assertThatThrownBy(() -> workerVerifier.verify(fixture.origin, fixture.ca, inspectionToken, "loadpilot-runners", null))
                    .isInstanceOf(WorkerCredentialVerifier.Failure.class);

            // W03: Worker-only SA passes worker verification, FAILS target inspection verification
            var workerId = workerVerifier.verify(fixture.origin, fixture.ca, workerOnlyToken, "loadpilot-runners", null);
            assertThat(workerId.uid()).isEqualTo("worker-uid-1");
            assertThatThrownBy(() -> inspectionVerifier.verify(fixture.origin, fixture.ca, workerOnlyToken, NS))
                    .isInstanceOf(InspectionCredentialVerifier.Failure.class)
                    .extracting(f -> ((InspectionCredentialVerifier.Failure) f).state())
                    .isEqualTo(InspectionCredentialVerifier.State.PERMISSION_DENIED);

            // W02/B06: Inspection SA without self-renewal RBAC reports selfRenewable=false cleanly
            var noRenewId = inspectionVerifier.verify(fixture.origin, fixture.ca, noRenewToken, NS);
            assertThat(noRenewId.selfRenewable()).isFalse();
        }
    }

    private static void stubProject(ProjectStore projects, Fixture fixture, String token, Instant exp) {
        when(projects.findRenewableInspection(NS)).thenReturn(new ProjectStore.RenewableProjectInspection(
                NS, 1, 1, fixture.origin, fixture.ca, SA_USER, SA_UID, NS, token, exp, "READY", null, 0));
    }

    private static String jwt(Instant exp, String jti) {
        var enc = Base64.getUrlEncoder().withoutPadding();
        String header = enc.encodeToString("{\"alg\":\"RS256\",\"typ\":\"JWT\"}".getBytes(StandardCharsets.UTF_8));
        String payload = enc.encodeToString(("{\"exp\":" + exp.getEpochSecond() + ",\"jti\":\"" + jti + "\"}").getBytes(StandardCharsets.UTF_8));
        return header + "." + payload + ".sig";
    }

    private static final class Fixture implements AutoCloseable {
        private record TokenMeta(String user, String uid, boolean canSelfRenew, boolean isWorkerOnly) {}
        private record Minted(String token, Instant expiresAt) {}

        private final HttpsServer server;
        final String ca;
        final String origin;
        final List<String> tokenRequestPaths = Collections.synchronizedList(new ArrayList<>());
        private final Map<String, TokenMeta> tokens = new ConcurrentHashMap<>();
        private final Map<String, Minted> mintMap = new ConcurrentHashMap<>();
        final Map<String, Integer> statusOverrides = new ConcurrentHashMap<>();
        final Map<String, String> rawBodyOverrides = new ConcurrentHashMap<>();

        Fixture() throws Exception {
            var cert = new HeldCertificate.Builder()
                    .commonName("inspection renewal fixture")
                    .addSubjectAlternativeName("127.0.0.1")
                    .certificateAuthority(0)
                    .build();
            ca = cert.certificatePem();
            server = HttpsServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.setHttpsConfigurator(new HttpsConfigurator(
                    new HandshakeCertificates.Builder().heldCertificate(cert).build().sslContext()));
            server.createContext("/", exchange -> {
                try (exchange) {
                    var body = JSON.readTree(exchange.getRequestBody());
                    String auth = exchange.getRequestHeaders().getFirst("Authorization");
                    String bearer = auth != null && auth.startsWith("Bearer ") ? auth.substring(7) : "";
                    String path = exchange.getRequestURI().getPath();
                    var reply = JSON.createObjectNode();
                    int status = 400;

                    if ("POST".equals(exchange.getRequestMethod()) && path.endsWith("/token")
                            && "TokenRequest".equals(body.path("kind").asText())) {
                        tokenRequestPaths.add(path);
                        if (rawBodyOverrides.containsKey(bearer)) {
                            byte[] raw = rawBodyOverrides.get(bearer).getBytes(StandardCharsets.UTF_8);
                            exchange.sendResponseHeaders(201, raw.length);
                            exchange.getResponseBody().write(raw);
                            return;
                        }
                        if (statusOverrides.containsKey(bearer)) {
                            int code = statusOverrides.get(bearer);
                            if (code == 429) exchange.getResponseHeaders().set("Retry-After", "90");
                            if (code == 302) exchange.getResponseHeaders().set("Location", "https://evil.invalid/steal");
                            exchange.sendResponseHeaders(code, 0);
                            return;
                        }
                        Minted next = mintMap.get(bearer);
                        if (next != null) {
                            reply.put("apiVersion", "authentication.k8s.io/v1").put("kind", "TokenRequest");
                            reply.putObject("status")
                                    .put("token", next.token())
                                    .put("expirationTimestamp", next.expiresAt().toString());
                            status = 201;
                        } else {
                            status = 401;
                        }
                    } else if ("POST".equals(exchange.getRequestMethod())
                            && path.equals("/apis/authentication.k8s.io/v1/selfsubjectreviews")) {
                        TokenMeta meta = tokens.get(bearer);
                        if (meta != null) {
                            reply.putObject("status").putObject("userInfo")
                                    .put("username", meta.user())
                                    .put("uid", meta.uid());
                            status = 201;
                        } else {
                            status = 401;
                        }
                    } else if ("POST".equals(exchange.getRequestMethod())
                            && path.equals("/apis/authorization.k8s.io/v1/selfsubjectaccessreviews")) {
                        TokenMeta meta = tokens.get(bearer);
                        if (meta == null) {
                            status = 401;
                        } else {
                            String res = body.at("/spec/resourceAttributes/resource").asText("");
                            String sub = body.at("/spec/resourceAttributes/subresource").asText("");
                            String reqNs = body.at("/spec/resourceAttributes/namespace").asText("");
                            boolean allowed;
                            if (meta.isWorkerOnly()) {
                                allowed = "loadpilot-runners".equals(reqNs)
                                        && Set.of("jobs", "configmaps", "networkpolicies", "pods").contains(res);
                            } else if ("serviceaccounts".equals(res) && "token".equals(sub)) {
                                allowed = meta.canSelfRenew();
                            } else {
                                allowed = NS.equals(reqNs) && Set.of("deployments", "replicasets", "pods", "services").contains(res);
                            }
                            reply.putObject("status").put("allowed", allowed);
                            status = 201;
                        }
                    }
                    byte[] bytes = reply.toString().getBytes(StandardCharsets.UTF_8);
                    exchange.sendResponseHeaders(status, bytes.length);
                    exchange.getResponseBody().write(bytes);
                }
            });
            server.start();
            origin = "https://127.0.0.1:" + server.getAddress().getPort();
        }

        void registerToken(String token, String user, String uid, boolean canSelfRenew) {
            tokens.put(token, new TokenMeta(user, uid, canSelfRenew, false));
        }

        void registerWorkerOnlyToken(String token, String user, String uid) {
            tokens.put(token, new TokenMeta(user, uid, false, true));
        }

        void mint(String from, String to, Instant expiresAt) {
            mintMap.put(from, new Minted(to, expiresAt));
        }

        @Override public void close() { server.stop(0); }
    }
}
