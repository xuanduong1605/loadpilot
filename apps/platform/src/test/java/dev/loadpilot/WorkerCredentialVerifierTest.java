package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpsConfigurator;
import com.sun.net.httpserver.HttpsServer;
import dev.loadpilot.integrations.EndpointPolicy;
import dev.loadpilot.integrations.WorkerCredentialVerifier;
import dev.loadpilot.integrations.WorkerCredentialVerifier.State;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import okhttp3.tls.HandshakeCertificates;
import okhttp3.tls.HeldCertificate;
import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class WorkerCredentialVerifierTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test void usesOnlyTlsPinnedSelfReviewsAndChecksTheRequiredNamespace() throws Exception {
        try (var fixture = new Fixture()) {
            var result = fixture.verify("worker-token", fixture.ca, "fixture");
            assertThat(result).isEqualTo(new WorkerCredentialVerifier.Identity("system:serviceaccount:fixture:worker", "worker-uid"));
            assertThat(fixture.requests).contains("jobs:create", "jobs:patch", "jobs:delete", "networkpolicies:list", "pods:get:log");
            assertThat(fixture.requests.getFirst()).isEqualTo("identity");
            assertThat(fixture.requests).hasSize(15);
        }
    }

    @Test void distinguishesAuthenticationPermissionsIdentityAndTls() throws Exception {
        try (var fixture = new Fixture()) {
            failure(() -> fixture.verify("expired-token", fixture.ca, "fixture"), State.AUTHENTICATION_FAILED);
            failure(() -> fixture.verify("forbidden-token", fixture.ca, "fixture"), State.PERMISSION_DENIED);
            failure(() -> fixture.verify("worker-token", fixture.ca, "other"), State.IDENTITY_MISMATCH);
            failure(() -> fixture.verify("worker-token", "", "fixture"), State.TLS_FAILED);
            assertThat(fixture.requests).allMatch(item -> item.equals("identity") || item.startsWith("jobs:"));
        }
    }

    @Test void reportsAnUnavailableListenerSeparatelyFromAuthentication() throws Exception {
        String origin;
        try (var listener = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            origin = "https://127.0.0.1:" + listener.getLocalPort();
        }
        var verifier = new WorkerCredentialVerifier(new EndpointPolicy(origin, "127.0.0.1"), JSON);
        failure(() -> verifier.verify(origin, "", "worker-token", "fixture", null), State.UNREACHABLE);
    }

    private void failure(ThrowingCallable action, State state) {
        assertThatThrownBy(action).isInstanceOfSatisfying(WorkerCredentialVerifier.Failure.class,
                failure -> assertThat(failure.state()).isEqualTo(state));
    }

    private static final class Fixture implements AutoCloseable {
        private final HttpsServer server;
        private final String ca;
        private final List<String> requests = Collections.synchronizedList(new ArrayList<>());
        private final String origin;

        Fixture() throws Exception {
            var certificate = new HeldCertificate.Builder().commonName("worker fixture").addSubjectAlternativeName("127.0.0.1")
                    .certificateAuthority(0).build();
            ca = certificate.certificatePem();
            server = HttpsServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.setHttpsConfigurator(new HttpsConfigurator(new HandshakeCertificates.Builder().heldCertificate(certificate).build().sslContext()));
            server.createContext("/", exchange -> {
                try (exchange) {
                    var request = JSON.readTree(exchange.getRequestBody());
                    var authorization = exchange.getRequestHeaders().getFirst("Authorization");
                    String pathname = exchange.getRequestURI().getPath();
                    var reply = JSON.createObjectNode();
                    int status = 400;
                    if ("Bearer expired-token".equals(authorization)) status = 401;
                    else if ("POST".equals(exchange.getRequestMethod()) && pathname.equals("/apis/authentication.k8s.io/v1/selfsubjectreviews")
                            && request.path("kind").asText().equals("SelfSubjectReview")) {
                        requests.add("identity");
                        reply.putObject("status").putObject("userInfo").put("username", "system:serviceaccount:fixture:worker").put("uid", "worker-uid");
                        status = 201;
                    } else if ("POST".equals(exchange.getRequestMethod()) && pathname.equals("/apis/authorization.k8s.io/v1/selfsubjectaccessreviews")
                            && request.path("kind").asText().equals("SelfSubjectAccessReview")) {
                        var attributes = request.at("/spec/resourceAttributes");
                        if (attributes.path("namespace").asText().equals("fixture")) {
                            String name = attributes.path("resource").asText() + ":" + attributes.path("verb").asText();
                            if (attributes.has("subresource")) name += ":" + attributes.path("subresource").asText();
                            requests.add(name);
                            reply.putObject("status").put("allowed", "Bearer worker-token".equals(authorization));
                            status = 201;
                        }
                    }
                    byte[] body = reply.toString().getBytes(StandardCharsets.UTF_8);
                    exchange.sendResponseHeaders(status, body.length);
                    exchange.getResponseBody().write(body);
                }
            });
            server.start();
            origin = "https://127.0.0.1:" + server.getAddress().getPort();
        }

        WorkerCredentialVerifier.Identity verify(String token, String trust, String namespace) throws Exception {
            var verifier = new WorkerCredentialVerifier(new EndpointPolicy(origin, "127.0.0.1"), JSON);
            return verifier.verify(origin, trust, token, namespace, List.of(InetAddress.getByName("127.0.0.1")));
        }

        @Override public void close() { server.stop(0); }
    }
}
