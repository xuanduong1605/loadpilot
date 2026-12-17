package dev.loadpilot.integrations;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpsConfigurator;
import com.sun.net.httpserver.HttpsServer;
import dev.loadpilot.integrations.k6.ExecutionClusterClients;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import okhttp3.tls.HandshakeCertificates;
import okhttp3.tls.HeldCertificate;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpServletRequest;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class WorkerTokenRenewerTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Instant NOW = Instant.parse("2026-12-17T12:00:00Z");
    private static final Clock FIXED_CLOCK = Clock.fixed(NOW, ZoneOffset.UTC);

    @Test
    void renewsDueTargetAndProjectTokensViaScopedTokenRequestAndPreservesRevision() throws Exception {
        String dueTargetToken = jwt(NOW.plusSeconds(1200), "target-old");
        String freshTargetToken = jwt(NOW.plusSeconds(3600), "target-new");
        String notDueToken = jwt(NOW.plusSeconds(2700), "not-due");
        String dueProjectToken = jwt(NOW.plusSeconds(600), "project-old");
        String freshProjectToken = jwt(NOW.plusSeconds(3600), "project-new");

        try (var fixture = new Fixture(
                MapEntry.of(dueTargetToken, freshTargetToken),
                MapEntry.of(dueProjectToken, freshProjectToken))) {
            var policy = new EndpointPolicy(fixture.origin, "127.0.0.1");
            var verifier = new WorkerCredentialVerifier(policy, JSON);
            var cipher = mock(SecretCipher.class);
            when(cipher.available()).thenReturn(true);

            UUID dueTargetId = UUID.randomUUID();
            UUID skipTargetId = UUID.randomUUID();
            var connections = mock(ConnectionStore.class);
            when(connections.listRenewableWorkers()).thenReturn(List.of(
                    new ConnectionStore.RenewableWorker(dueTargetId, 3, 5, fixture.origin, fixture.ca,
                            "loadpilot-workers", "system:serviceaccount:loadpilot-workers:k6-runner", "worker-uid-1", dueTargetToken),
                    new ConnectionStore.RenewableWorker(skipTargetId, 1, 2, fixture.origin, fixture.ca,
                            "loadpilot-workers", "system:serviceaccount:loadpilot-workers:k6-runner", "worker-uid-1", notDueToken)));
            when(connections.applyRenewedToken(
                    eq(dueTargetId), eq(5L), eq(3L), eq(fixture.origin), eq(fixture.ca),
                    eq("loadpilot-workers"), eq("system:serviceaccount:loadpilot-workers:k6-runner"), eq("worker-uid-1"),
                    eq(freshTargetToken), eq(WorkerTokenRenewer.SYSTEM_ACTOR), eq("EXECUTION_CREDENTIAL_AUTO_RENEWED")))
                    .thenReturn(true);

            var projects = mock(ProjectStore.class);
            when(projects.listRenewableWorkers()).thenReturn(List.of(
                    new ProjectStore.RenewableProjectWorker("shop-lab", 2, 4, fixture.origin, fixture.ca,
                            "loadpilot-workers", "system:serviceaccount:loadpilot-workers:k6-runner", "worker-uid-1", dueProjectToken)));
            when(projects.applyRenewedToken(
                    eq("shop-lab"), eq(4L), eq(2L), eq(fixture.origin), eq(fixture.ca),
                    eq("loadpilot-workers"), eq("system:serviceaccount:loadpilot-workers:k6-runner"), eq("worker-uid-1"),
                    eq(freshProjectToken), eq(WorkerTokenRenewer.SYSTEM_ACTOR), eq("PROJECT_WORKER_AUTO_RENEWED")))
                    .thenReturn(true);

            var clusters = mock(ExecutionClusterClients.class);
            when(clusters.binding(any(), anyString())).thenThrow(new ExecutionClusterClients.Problem(503, "none"));

            var renewer = new WorkerTokenRenewer(connections, projects, clusters, policy, verifier, cipher, JSON,
                    FIXED_CLOCK, true, 1800, 3600);

            var summary = renewer.renewDueTokens();
            assertThat(summary).isEqualTo(new WorkerTokenRenewer.SweepSummary(3, 2, 1, 0, 0));
            assertThat(fixture.tokenRequestPaths).containsExactly(
                    "/api/v1/namespaces/loadpilot-workers/serviceaccounts/k6-runner/token",
                    "/api/v1/namespaces/loadpilot-workers/serviceaccounts/k6-runner/token");
            assertThat(fixture.requestedDurations).containsExactly(3600L, 3600L);
            verify(connections, never()).applyRenewedToken(eq(skipTargetId), anyLong(), anyLong(), anyString(), anyString(),
                    anyString(), anyString(), anyString(), anyString(), anyString(), anyString());
        }
    }

    @Test
    void skipsExpiredTokensAndReportsBootstrapRequiredWithoutCallingCluster() throws Exception {
        String expiredToken = jwt(NOW.minusSeconds(300), "expired");
        try (var fixture = new Fixture()) {
            var policy = new EndpointPolicy(fixture.origin, "127.0.0.1");
            var verifier = new WorkerCredentialVerifier(policy, JSON);
            var cipher = mock(SecretCipher.class);
            when(cipher.available()).thenReturn(true);

            UUID targetId = UUID.randomUUID();
            var worker = new ConnectionStore.RenewableWorker(targetId, 1, 1, fixture.origin, fixture.ca,
                    "loadpilot-workers", "system:serviceaccount:loadpilot-workers:k6-runner", "worker-uid-1", expiredToken);
            var connections = mock(ConnectionStore.class);
            when(connections.listRenewableWorkers()).thenReturn(List.of(worker));
            when(connections.directWorkerView(targetId)).thenReturn(new ConnectionStore.WorkerView(
                    1, 1, fixture.origin, fixture.ca, "loadpilot-workers",
                    "system:serviceaccount:loadpilot-workers:k6-runner", "worker-uid-1", false));
            when(connections.findRenewableWorker(targetId)).thenReturn(worker);

            var projects = mock(ProjectStore.class);
            when(projects.listRenewableWorkers()).thenReturn(List.of());
            var clusters = mock(ExecutionClusterClients.class);

            var renewer = new WorkerTokenRenewer(connections, projects, clusters, policy, verifier, cipher, JSON,
                    FIXED_CLOCK, true, 1800, 3600);

            var summary = renewer.renewDueTokens();
            assertThat(summary).isEqualTo(new WorkerTokenRenewer.SweepSummary(1, 0, 0, 1, 0));

            var onDemand = renewer.renewTargetNow(targetId, "admin");
            assertThat(onDemand.renewed()).isFalse();
            assertThat(onDemand.state()).isEqualTo("AUTHENTICATION_FAILED");
            assertThat(onDemand.message()).contains("expired").contains("bootstrap");
            assertThat(fixture.tokenRequestPaths).isEmpty();
        }
    }

    @Test
    void reportsPermissionDeniedIdentityMismatchTlsFailureAndConcurrentConflict() throws Exception {
        String forbiddenToken = jwt(NOW.plusSeconds(600), "forbidden");
        String mismatchOldToken = jwt(NOW.plusSeconds(600), "mismatch-old");
        String mismatchNewToken = jwt(NOW.plusSeconds(3600), "mismatch-new");
        String conflictOldToken = jwt(NOW.plusSeconds(600), "conflict-old");
        String conflictNewToken = jwt(NOW.plusSeconds(3600), "conflict-new");

        try (var fixture = new Fixture(
                MapEntry.of(mismatchOldToken, mismatchNewToken),
                MapEntry.of(conflictOldToken, conflictNewToken))) {
            fixture.forbiddenTokens.add(forbiddenToken);
            fixture.uidOverrides.put(mismatchNewToken, "different-uid-999");

            var policy = new EndpointPolicy(fixture.origin, "127.0.0.1");
            var verifier = new WorkerCredentialVerifier(policy, JSON);
            var cipher = mock(SecretCipher.class);
            when(cipher.available()).thenReturn(true);
            var connections = mock(ConnectionStore.class);
            var projects = mock(ProjectStore.class);
            var clusters = mock(ExecutionClusterClients.class);
            when(clusters.binding(any(), anyString())).thenThrow(new ExecutionClusterClients.Problem(503, "none"));

            var renewer = new WorkerTokenRenewer(connections, projects, clusters, policy, verifier, cipher, JSON,
                    FIXED_CLOCK, true, 1800, 3600);

            // 1) Missing serviceaccounts/token create RBAC -> PERMISSION_DENIED
            UUID t1 = UUID.randomUUID();
            stubDirect(connections, t1, fixture.origin, fixture.ca, forbiddenToken);
            var denied = renewer.renewTargetNow(t1, "admin");
            assertThat(denied.renewed()).isFalse();
            assertThat(denied.state()).isEqualTo("PERMISSION_DENIED");
            assertThat(denied.message()).contains("serviceaccounts/token").contains("k6-runner");

            // 2) Identity UID mismatch on renewed token -> IDENTITY_MISMATCH
            UUID t2 = UUID.randomUUID();
            stubDirect(connections, t2, fixture.origin, fixture.ca, mismatchOldToken);
            var mismatch = renewer.renewTargetNow(t2, "admin");
            assertThat(mismatch.renewed()).isFalse();
            assertThat(mismatch.state()).isEqualTo("IDENTITY_MISMATCH");

            // 3) Missing CA -> TLS_FAILED
            UUID t3 = UUID.randomUUID();
            stubDirect(connections, t3, fixture.origin, "", conflictOldToken);
            var tls = renewer.renewTargetNow(t3, "admin");
            assertThat(tls.renewed()).isFalse();
            assertThat(tls.state()).isEqualTo("TLS_FAILED");

            // 4) Concurrent version update -> CONFLICT
            UUID t4 = UUID.randomUUID();
            stubDirect(connections, t4, fixture.origin, fixture.ca, conflictOldToken);
            when(connections.applyRenewedToken(eq(t4), anyLong(), anyLong(), anyString(), anyString(),
                    anyString(), anyString(), anyString(), eq(conflictNewToken), eq("admin"), eq("EXECUTION_CREDENTIAL_RENEWED")))
                    .thenReturn(false);
            var conflict = renewer.renewTargetNow(t4, "admin");
            assertThat(conflict.renewed()).isFalse();
            assertThat(conflict.state()).isEqualTo("CONFLICT");
        }
    }

    @Test
    void renewsInheritedProjectWorkerRejectsLegacyDirectWorkerAndHandlesUnreachable() throws Exception {
        String oldToken = jwt(NOW.plusSeconds(600), "proj-inherit-old");
        String newToken = jwt(NOW.plusSeconds(3600), "proj-inherit-new");

        try (var fixture = new Fixture(MapEntry.of(oldToken, newToken))) {
            var policy = new EndpointPolicy(fixture.origin, "127.0.0.1");
            var verifier = new WorkerCredentialVerifier(policy, JSON);
            var cipher = mock(SecretCipher.class);
            when(cipher.available()).thenReturn(true);
            var connections = mock(ConnectionStore.class);
            var projects = mock(ProjectStore.class);
            var clusters = mock(ExecutionClusterClients.class);

            // Inherited project worker renewal
            UUID inheritedTarget = UUID.randomUUID();
            when(connections.directWorkerView(inheritedTarget)).thenReturn(null);
            when(connections.targetNamespace(inheritedTarget)).thenReturn("shop-lab");
            when(projects.findRenewableWorker("shop-lab")).thenReturn(new ProjectStore.RenewableProjectWorker(
                    "shop-lab", 2, 7, fixture.origin, fixture.ca,
                    "loadpilot-workers", "system:serviceaccount:loadpilot-workers:k6-runner", "worker-uid-1", oldToken));
            when(projects.applyRenewedToken(eq("shop-lab"), eq(7L), eq(2L), eq(fixture.origin), eq(fixture.ca),
                    eq("loadpilot-workers"), eq("system:serviceaccount:loadpilot-workers:k6-runner"), eq("worker-uid-1"),
                    eq(newToken), eq("admin"), eq("PROJECT_WORKER_RENEWED"))).thenReturn(true);

            var renewer = new WorkerTokenRenewer(connections, projects, clusters, policy, verifier, cipher, JSON,
                    FIXED_CLOCK, true, 1800, 3600);

            var inheritedOutcome = renewer.renewTargetNow(inheritedTarget, "admin");
            assertThat(inheritedOutcome.renewed()).isTrue();
            assertThat(inheritedOutcome.inherited()).isTrue();
            assertThat(inheritedOutcome.revision()).isEqualTo(2L);
            assertThat(inheritedOutcome.version()).isEqualTo(8L);
            assertThat(inheritedOutcome.tokenExpiresAt()).isEqualTo(NOW.plusSeconds(3600));
            assertThat(inheritedOutcome.toString()).doesNotContain(newToken);

            // Legacy direct worker rejected cleanly
            UUID legacyTarget = UUID.randomUUID();
            when(connections.directWorkerView(legacyTarget)).thenReturn(new ConnectionStore.WorkerView(
                    1, 1, fixture.origin, fixture.ca, null, null, null, true));
            var legacyOutcome = renewer.renewTargetNow(legacyTarget, "admin");
            assertThat(legacyOutcome.renewed()).isFalse();
            assertThat(legacyOutcome.state()).isEqualTo("SCOPE_DENIED");
        }

        // Unreachable endpoint
        String closedOrigin;
        try (var socket = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            closedOrigin = "https://127.0.0.1:" + socket.getLocalPort();
        }
        var closedPolicy = new EndpointPolicy(closedOrigin, "127.0.0.1");
        var closedVerifier = new WorkerCredentialVerifier(closedPolicy, JSON);
        var cipher = mock(SecretCipher.class);
        when(cipher.available()).thenReturn(true);
        var connections = mock(ConnectionStore.class);
        UUID unreachableTarget = UUID.randomUUID();
        stubDirect(connections, unreachableTarget, closedOrigin, "", oldToken);
        var clusters = mock(ExecutionClusterClients.class);
        when(clusters.binding(any(), anyString())).thenThrow(new ExecutionClusterClients.Problem(503, "none"));
        var unreachableRenewer = new WorkerTokenRenewer(connections, mock(ProjectStore.class), clusters, closedPolicy,
                closedVerifier, cipher, JSON, FIXED_CLOCK, true, 1800, 3600);
        var unreachable = unreachableRenewer.renewTargetNow(unreachableTarget, "admin");
        assertThat(unreachable.renewed()).isFalse();
        assertThat(unreachable.state()).isEqualTo("UNREACHABLE");
    }

    @Test
    void extractsOnlyExactNamespaceScopedServiceAccountNames() {
        assertThat(WorkerTokenRenewer.extractServiceAccountName("loadpilot-workers",
                "system:serviceaccount:loadpilot-workers:k6-runner")).isEqualTo("k6-runner");
        assertThat(WorkerTokenRenewer.extractServiceAccountName("loadpilot-workers",
                "system:serviceaccount:other-ns:k6-runner")).isNull();
        assertThat(WorkerTokenRenewer.extractServiceAccountName("loadpilot-workers",
                "system:serviceaccount:loadpilot-workers:../admin")).isNull();
        assertThat(WorkerTokenRenewer.extractServiceAccountName("bad_ns",
                "system:serviceaccount:bad_ns:runner")).isNull();
    }

    @Test
    void schedulerSwallowsTransientErrorsAndApisExposeRenewalEndpointsAndConfig() throws Exception {
        var renewer = mock(WorkerTokenRenewer.class);
        when(renewer.renewDueTokens()).thenThrow(new IllegalStateException("db down"));
        var schedule = new WorkerTokenRenewalSchedule(renewer);
        schedule.poll(); // Must never propagate out of @Scheduled.

        when(renewer.isAutoRenewalEnabled()).thenReturn(true);
        when(renewer.renewBeforeExpirySeconds()).thenReturn(1800L);
        when(renewer.tokenDurationSeconds()).thenReturn(3600L);
        UUID targetId = UUID.randomUUID();
        var expected = new WorkerTokenRenewer.Outcome("READY", "Renewed", NOW.plusSeconds(3600), 1L, 2L, true, false);
        when(renewer.renewTargetNow(targetId, "admin")).thenReturn(expected);
        when(renewer.renewProjectNow("shop-lab", "admin")).thenReturn(expected);

        var cipher = mock(SecretCipher.class);
        when(cipher.available()).thenReturn(true);
        var policy = new EndpointPolicy("https://127.0.0.1:16443", "127.0.0.1");
        var connectionApi = new ConnectionApi(
                mock(ConnectionStore.class), cipher, policy, mock(SystemInspector.class),
                mock(SystemRegistration.class), mock(WorkerConnections.class),
                mock(WorkerCredentialVerifier.class), renewer);
        var request = new MockHttpServletRequest();
        request.setServerName("127.0.0.1");
        var cfg = connectionApi.config(request);
        assertThat(cfg.get("workerTokenAutoRenewal")).isEqualTo(true);
        assertThat(cfg.get("workerTokenRenewBeforeSeconds")).isEqualTo(1800L);
        assertThat(cfg.get("workerTokenDurationSeconds")).isEqualTo(3600L);
        assertThat(connectionApi.renewExecutionCredential(targetId, () -> "admin")).isEqualTo(expected);

        var projectApi = new ProjectApi(mock(ProjectStore.class), mock(WorkerCredentialVerifier.class),
                mock(SystemInspector.class), renewer);
        assertThat(projectApi.renewWorker("shop-lab", () -> "admin")).isEqualTo(expected);
    }

    private static void stubDirect(ConnectionStore connections, UUID targetId, String origin, String ca, String token) {
        when(connections.directWorkerView(targetId)).thenReturn(new ConnectionStore.WorkerView(
                1, 1, origin, ca, "loadpilot-workers",
                "system:serviceaccount:loadpilot-workers:k6-runner", "worker-uid-1", false));
        when(connections.findRenewableWorker(targetId)).thenReturn(new ConnectionStore.RenewableWorker(
                targetId, 1, 1, origin, ca,
                "loadpilot-workers", "system:serviceaccount:loadpilot-workers:k6-runner", "worker-uid-1", token));
    }

    private static String jwt(Instant exp, String jti) {
        String header = Base64.getUrlEncoder().withoutPadding()
                .encodeToString("{\"alg\":\"RS256\",\"typ\":\"JWT\"}".getBytes(StandardCharsets.UTF_8));
        String payload = Base64.getUrlEncoder().withoutPadding()
                .encodeToString(("{\"exp\":" + exp.getEpochSecond() + ",\"jti\":\"" + jti + "\"}").getBytes(StandardCharsets.UTF_8));
        return header + "." + payload + ".signature";
    }

    private record MapEntry(String currentToken, String mintedToken) {
        static MapEntry of(String currentToken, String mintedToken) { return new MapEntry(currentToken, mintedToken); }
    }

    private static final class Fixture implements AutoCloseable {
        private final HttpsServer server;
        private final String ca;
        private final String origin;
        private final List<String> tokenRequestPaths = Collections.synchronizedList(new ArrayList<>());
        private final List<Long> requestedDurations = Collections.synchronizedList(new ArrayList<>());
        private final Map<String, String> mintMap = new ConcurrentHashMap<>();
        private final Set<String> forbiddenTokens = Collections.newSetFromMap(new ConcurrentHashMap<>());
        private final Map<String, String> uidOverrides = new ConcurrentHashMap<>();

        Fixture(MapEntry... entries) throws Exception {
            for (var entry : entries) mintMap.put(entry.currentToken(), entry.mintedToken());
            var cert = new HeldCertificate.Builder()
                    .commonName("worker renewal fixture")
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

                    if ("POST".equals(exchange.getRequestMethod())
                            && path.equals("/api/v1/namespaces/loadpilot-workers/serviceaccounts/k6-runner/token")
                            && "TokenRequest".equals(body.path("kind").asText())) {
                        tokenRequestPaths.add(path);
                        requestedDurations.add(body.at("/spec/expirationSeconds").asLong());
                        if (forbiddenTokens.contains(bearer)) {
                            status = 403;
                        } else if (mintMap.containsKey(bearer)) {
                            String next = mintMap.get(bearer);
                            reply.put("apiVersion", "authentication.k8s.io/v1")
                                    .put("kind", "TokenRequest");
                            reply.putObject("status")
                                    .put("token", next)
                                    .put("expirationTimestamp", NOW.plusSeconds(3600).toString());
                            status = 201;
                        } else {
                            status = 401;
                        }
                    } else if ("POST".equals(exchange.getRequestMethod())
                            && path.equals("/apis/authentication.k8s.io/v1/selfsubjectreviews")) {
                        String uid = uidOverrides.getOrDefault(bearer, "worker-uid-1");
                        reply.putObject("status").putObject("userInfo")
                                .put("username", "system:serviceaccount:loadpilot-workers:k6-runner")
                                .put("uid", uid);
                        status = 201;
                    } else if ("POST".equals(exchange.getRequestMethod())
                            && path.equals("/apis/authorization.k8s.io/v1/selfsubjectaccessreviews")) {
                        reply.putObject("status").put("allowed", true);
                        status = 201;
                    }
                    byte[] bytes = reply.toString().getBytes(StandardCharsets.UTF_8);
                    exchange.sendResponseHeaders(status, bytes.length);
                    exchange.getResponseBody().write(bytes);
                }
            });
            server.start();
            origin = "https://127.0.0.1:" + server.getAddress().getPort();
        }

        @Override
        public void close() {
            server.stop(0);
        }
    }
}
