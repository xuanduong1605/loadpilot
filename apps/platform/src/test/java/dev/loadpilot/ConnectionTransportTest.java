package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.targets.TargetInput;
import dev.loadpilot.targets.TargetStore;
import java.net.CookieManager;
import java.net.CookiePolicy;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "server.address=127.0.0.1", "platform.username=admin", "platform.password=integration-test-password-123",
        "platform.connections.master-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        "platform.connections.allowed-origins=https://127.0.0.1:18443",
        "platform.connections.allowed-addresses=127.0.0.1",
        "spring.datasource.url=${TEST_DATABASE_URL}", "spring.datasource.username=${TEST_DATABASE_USER}",
        "spring.datasource.password=${TEST_DATABASE_PASSWORD}"
})
class ConnectionTransportTest {
    @LocalServerPort int port;
    @Autowired TargetStore targets;
    @Autowired ObjectMapper json;

    @Test void realTomcatDistinguishesPlainProxyLocalAndTrustedHttpsWrites() throws Exception {
        String origin = "http://127.0.0.1:" + port;
        var session = HttpClient.newBuilder().cookieHandler(new CookieManager(null, CookiePolicy.ACCEPT_ALL)).build();
        var csrf = csrf(session, origin);
        var login = HttpRequest.newBuilder(URI.create(origin + "/api/access/login"))
                .header(csrf.header(), csrf.token()).header("Content-Type", "application/x-www-form-urlencoded")
                .POST(HttpRequest.BodyPublishers.ofString("username=admin&password=integration-test-password-123")).build();
        assertThat(session.send(login, HttpResponse.BodyHandlers.discarding()).statusCode()).isEqualTo(200);

        var target = targets.create(new TargetInput("Transport fixture " + UUID.randomUUID(), "https://fixture.invalid",
                "STAGING", "fixture", "app", "app", null, null, null), "admin");
        String url = origin + "/api/integrations/targets/" + target.id() + "/connection";
        var request = json.createObjectNode().put("revision", 0).put("targetRevision", 1)
                .put("kubernetesUrl", "https://127.0.0.1:18443").put("kubernetesCa", "").put("kubernetesToken", "fixture-readonly")
                .put("prometheusUrl", "").put("prometheusCa", "").put("prometheusToken", "").put("readOnlyAcknowledged", true);
        csrf = csrf(session, origin);
        var plainProxy = put(url, csrf, request.toString()).header("X-Forwarded-Proto", "http").build();
        var denied = session.send(plainProxy, HttpResponse.BodyHandlers.ofString());
        assertThat(denied.statusCode()).isEqualTo(400);
        assertThat(json.readTree(denied.body()).path("code").asText()).isEqualTo("SECURE_TRANSPORT_REQUIRED");
        var local = put(url, csrf, request.toString()).build();
        assertThat(session.send(local, HttpResponse.BodyHandlers.discarding()).statusCode()).isEqualTo(200);
        request.put("revision", 1).put("targetRevision", 2);
        var trustedHttps = put(url, csrf, request.toString()).header("X-Forwarded-Proto", "https")
                .header("X-Forwarded-For", "192.0.2.9").build();
        assertThat(session.send(trustedHttps, HttpResponse.BodyHandlers.discarding()).statusCode()).isEqualTo(200);
    }

    private Csrf csrf(HttpClient session, String origin) throws Exception {
        var response = session.send(HttpRequest.newBuilder(URI.create(origin + "/api/access/csrf")).GET().build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).isEqualTo(200);
        var body = json.readTree(response.body());
        return new Csrf(body.path("headerName").asText(), body.path("token").asText());
    }

    private HttpRequest.Builder put(String url, Csrf csrf, String body) {
        return HttpRequest.newBuilder(URI.create(url)).header(csrf.header(), csrf.token())
                .header("Content-Type", "application/json").PUT(HttpRequest.BodyPublishers.ofString(body));
    }

    private record Csrf(String header, String token) {}
}
