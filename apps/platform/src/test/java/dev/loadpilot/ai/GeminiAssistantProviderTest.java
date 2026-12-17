package dev.loadpilot.ai;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import okhttp3.HttpUrl;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class GeminiAssistantProviderTest {
    private static final String MODEL = "gemini-3.5-flash-lite";
    private static final String KEY = "synthetic-gemini-key";
    private final ObjectMapper json = new ObjectMapper();

    @Test void registersOnlyWithAConfiguredKey() {
        var application = new ApplicationContextRunner().withUserConfiguration(GeminiAssistantConfiguration.class)
                .withBean(ObjectMapper.class, () -> json);
        application.withPropertyValues("GEMINI_API_KEY=").run(context -> assertThat(context).doesNotHaveBean(AssistantProvider.class));
        application.withPropertyValues("GEMINI_API_KEY=" + KEY)
                .run(context -> assertThat(context).hasSingleBean(AssistantProvider.class));
    }

    @Test void sendsABoundedTextRequestWithoutStoredRecordData() throws Exception {
        try (var fixture = new Fixture()) {
            fixture.reply.set("""
                    {"candidates":[{"finishReason":"STOP","content":{"parts":[
                    {"thought":true,"text":"private thinking"},{"text":"Start with "},{"text":"a bounded ramp."}]}}]}
                    """);
            try (var assistant = fixture.provider()) {
                assertThat(assistant.advise(question())).isEqualTo("Start with a bounded ramp.");
            }
            assertThat(fixture.method.get()).isEqualTo("POST");
            assertThat(fixture.path.get()).isEqualTo("/v1beta/models/" + MODEL + ":generateContent");
            assertThat(fixture.key.get()).isEqualTo(KEY);
            assertThat(fixture.body.get()).doesNotContain(KEY, "internal metric");
            var wire = json.readTree(fixture.body.get());
            assertThat(wire.has("tools")).isFalse();
            assertThat(wire.path("generationConfig").path("maxOutputTokens").asInt()).isEqualTo(GeminiAssistantProvider.CHAT_MAX_OUTPUT_TOKENS);
            var prompt = json.readTree(wire.at("/contents/0/parts/0/text").textValue());
            assertThat(prompt.path("task").textValue()).isEqualTo("SCRIPT");
            assertThat(prompt.path("question").textValue()).isEqualTo("How should I revise the ramp?");
            assertThat(prompt.at("/recent/0/reply").textValue()).isEqualTo("Use finite phases.");
        }
    }

    @Test void rejectsHttpErrorsRedirectsAndUnusableReplies() throws Exception {
        try (var fixture = new Fixture(); var assistant = fixture.provider()) {
            fixture.status.set(429);
            fixture.reply.set(KEY);
            assertIssue(assistant, AssistantProvider.Issue.BUSY);
            fixture.status.set(302);
            assertIssue(assistant, AssistantProvider.Issue.UNAVAILABLE);
            fixture.status.set(503);
            assertIssue(assistant, AssistantProvider.Issue.UNAVAILABLE);
            fixture.status.set(200);
            for (String body : List.of("", "invalid json", "{}", "x".repeat(64 * 1024 + 1), """
                    {"promptFeedback":{"blockReason":"SAFETY"}}
                    """, """
                    {"candidates":[{"finishReason":"STOP","content":{"parts":[{"functionCall":{"name":"start"}}]}}]}
                    """)) {
                fixture.reply.set(body);
                assertIssue(assistant, AssistantProvider.Issue.INVALID_RESPONSE);
            }
            assertThat(fixture.calls.get()).isEqualTo(9);
        }
    }

    @Test void classifiesMaxTokensTerminationAsTokenLimitAndBoundsConfiguredTimeout() throws Exception {
        try (var fixture = new Fixture(); var assistant = fixture.provider()) {
            // Reproduces live gemini-3.8-flash MAX_TOKENS termination (26 candidate + 737 thought tokens).
            fixture.reply.set("""
                    {"candidates":[{"finishReason":"MAX_TOKENS","content":{"parts":[{"text":"partial answer"}]}}],
                    "usageMetadata":{"promptTokenCount":412,"candidatesTokenCount":26,"thoughtsTokenCount":737}}
                    """);
            assertIssue(assistant, AssistantProvider.Issue.TOKEN_LIMIT);
        }
        assertThatThrownBy(() -> AssistantSuggestions.Result.failed(AssistantProvider.Issue.TOKEN_LIMIT)
                .require("Retry with a narrower question."))
                .isInstanceOfSatisfying(ResponseStatusException.class, failure -> {
                    assertThat(failure.getStatusCode()).isEqualTo(HttpStatus.BAD_GATEWAY);
                    assertThat(failure.getReason()).isEqualTo("Gemini reached its response token limit before finishing. Retry with a narrower question.");
                });
        assertThat(GeminiAssistantConfiguration.parseTimeoutSeconds(null)).isEqualTo(30);
        assertThat(GeminiAssistantConfiguration.parseTimeoutSeconds("2")).isEqualTo(5);
        assertThat(GeminiAssistantConfiguration.parseTimeoutSeconds("120")).isEqualTo(55);
        assertThat(GeminiAssistantConfiguration.parseTimeoutSeconds("22")).isEqualTo(22);
        assertThat(GeminiAssistantConfiguration.parseTimeoutSeconds("not-a-number")).isEqualTo(30);
    }

    @Test void sendsOnlyTheGoalAndSchemaForSettings() throws Exception {
        try (var fixture = new Fixture(); var assistant = fixture.provider()) {
            var schema = json.createObjectNode().put("type", "object");
            fixture.reply.set("""
                    {"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"{\\"changes\\":[]}"}]}}]}
                    """);
            assertThat(assistant.proposeSettings("Use 5 iterations/s.", schema)).isEqualTo("{\"changes\":[]}");
            var wire = json.readTree(fixture.body.get());
            assertThat(wire.at("/generationConfig/responseMimeType").textValue()).isEqualTo("application/json");
            assertThat(wire.at("/generationConfig/maxOutputTokens").asInt()).isEqualTo(GeminiAssistantProvider.STRUCTURED_MAX_OUTPUT_TOKENS);
            assertThat(wire.at("/generationConfig/responseJsonSchema")).isEqualTo(schema);
            assertThat(json.readTree(wire.at("/contents/0/parts/0/text").textValue()))
                    .isEqualTo(json.createObjectNode().put("goal", "Use 5 iterations/s."));
            assertThat(wire.has("tools")).isFalse();
        }
    }

    @Test void instructsRunAnalysisToGroundFindingsInObservedMetrics() throws Exception {
        try (var fixture = new Fixture(); var assistant = fixture.provider()) {
            var schema = json.createObjectNode().put("type", "object");
            var evidence = json.createObjectNode().put("outcome", "FAIL");
            fixture.reply.set("""
                    {"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"{\\"summary\\":\\"Latency exceeded threshold.\\",\\"findings\\":[]}"}]}}]}
                    """);
            assertThat(assistant.analyzeRun(evidence, schema))
                    .isEqualTo("{\"summary\":\"Latency exceeded threshold.\",\"findings\":[]}");
            var wire = json.readTree(fixture.body.get());
            String instructions = wire.at("/systemInstruction/parts/0/text").textValue();
            assertThat(instructions)
                    .contains("Clearly distinguish observed metrics from candidate causes")
                    .contains("never label a\nlow steady requested rate as \"peak load\"")
                    .contains("never assert unmeasured internals")
                    .contains("Tie every suggestedCheck strictly to concrete observable data")
                    .contains("empty findings array")
                    .contains("aggregate percentiles across all requests");
            assertThat(wire.at("/generationConfig/maxOutputTokens").asInt()).isEqualTo(GeminiAssistantProvider.STRUCTURED_MAX_OUTPUT_TOKENS);
            assertThat(json.readTree(wire.at("/contents/0/parts/0/text").textValue())).isEqualTo(evidence);
        }
    }

    @Test void distinguishesProviderRequestRejectionFromAnOutage() throws Exception {
        try (var fixture = new Fixture(); var assistant = fixture.provider()) {
            fixture.status.set(400);
            fixture.reply.set("upstream diagnostics with " + KEY);
            var schema = json.createObjectNode().put("type", "object");
            assertThatThrownBy(() -> assistant.proposeSettings("Use 5 iterations/s.", schema))
                    .hasNoCause().hasMessageNotContaining(KEY)
                    .isInstanceOfSatisfying(AssistantProvider.ProviderFailure.class,
                            failure -> assertThat(failure.issue()).isEqualTo(AssistantProvider.Issue.REQUEST_REJECTED));
            assertThat(fixture.calls.get()).isOne();
        }
        assertThatThrownBy(() -> AssistantSuggestions.Result.failed(AssistantProvider.Issue.REQUEST_REJECTED)
                .require("Continue editing manually."))
                .isInstanceOfSatisfying(ResponseStatusException.class, failure -> {
                    assertThat(failure.getStatusCode()).isEqualTo(HttpStatus.BAD_GATEWAY);
                    assertThat(failure.getReason()).isEqualTo("Gemini rejected the request. Continue editing manually.");
                });
    }

    @Test @Timeout(15) void timesOutWhenTheProviderStallsAfterSendingHeaders() throws Exception {
        try (var fixture = new Fixture(); var assistant = fixture.provider(Duration.ofSeconds(2))) {
            fixture.reply.set("The provider will stall before this body.");
            fixture.stallBody.set(true);
            assertIssue(assistant, AssistantProvider.Issue.TIMEOUT);
            assertThat(fixture.calls.get()).isOne();
        }
    }

    @Test void alignsReadAndWriteTimeoutsWithConfiguredCallTimeoutForThinkingModels() throws Exception {
        try (var fixture = new Fixture();
             var defaultProvider = fixture.provider();
             var customProvider = fixture.provider(Duration.ofSeconds(25))) {
            assertThat(defaultProvider.callTimeoutMillis()).isEqualTo(30_000);
            assertThat(defaultProvider.readTimeoutMillis()).isEqualTo(30_000);
            assertThat(defaultProvider.writeTimeoutMillis()).isEqualTo(30_000);
            assertThat(customProvider.callTimeoutMillis()).isEqualTo(25_000);
            assertThat(customProvider.readTimeoutMillis()).isEqualTo(25_000);
            assertThat(customProvider.writeTimeoutMillis()).isEqualTo(25_000);
        }
    }

    @Test void instructsChatToEnforceLoadpilotScriptConstraintsAndResourceFreshnessChecks() throws Exception {
        try (var fixture = new Fixture(); var assistant = fixture.provider()) {
            fixture.reply.set("""
                    {"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"Hypothesis: separate approved read-only scripts."}]}}]}
                    """);
            assistant.advise(question());
            var wire = json.readTree(fixture.body.get());
            String instructions = wire.at("/systemInstruction/parts/0/text").textValue();
            assertThat(instructions)
                    .contains("export default function ()")
                    .contains("Never propose `export const options`")
                    .contains("platform-controlled experiment settings")
                    .contains("aggregate HTTP percentiles")
                    .contains("separately approved")
                    .contains("endpoint diagnostic")
                    .contains("iterations/s")
                    .contains("requests/s")
                    .contains("unverified hypotheses")
                    .contains("container_cpu_usage_seconds_total");
        }
    }

    private static AssistantProvider.Request question() {
        return new AssistantProvider.Request(AssistantApi.Task.SCRIPT, "How should I revise the ramp?", "internal metric",
                List.of(new AssistantProvider.Exchange("How do I start?", "Use finite phases.")));
    }

    private static void assertIssue(AssistantProvider assistant, AssistantProvider.Issue issue) {
        assertThatThrownBy(() -> assistant.advise(question())).hasNoCause()
                .isInstanceOfSatisfying(AssistantProvider.ProviderFailure.class, failure -> assertThat(failure.issue()).isEqualTo(issue));
    }

    private class Fixture implements AutoCloseable {
        private final HttpServer server;
        private final AtomicInteger status = new AtomicInteger(200);
        private final AtomicInteger calls = new AtomicInteger();
        private final AtomicBoolean stallBody = new AtomicBoolean();
        private final CountDownLatch releaseBody = new CountDownLatch(1);
        private final AtomicReference<String> reply = new AtomicReference<>("");
        private final AtomicReference<String> key = new AtomicReference<>();
        private final AtomicReference<String> path = new AtomicReference<>();
        private final AtomicReference<String> body = new AtomicReference<>();
        private final AtomicReference<String> method = new AtomicReference<>();

        Fixture() throws IOException {
            server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.createContext("/", exchange -> {
                try (exchange) {
                    calls.incrementAndGet();
                    method.set(exchange.getRequestMethod());
                    key.set(exchange.getRequestHeaders().getFirst("x-goog-api-key"));
                    path.set(exchange.getRequestURI().toString());
                    body.set(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
                    exchange.getResponseHeaders().set("Location", "/redirected");
                    exchange.getResponseHeaders().set("Retry-After", "0");
                    byte[] data = reply.get().getBytes(StandardCharsets.UTF_8);
                    exchange.sendResponseHeaders(status.get(), data.length);
                    if (stallBody.get()) {
                        try {
                            releaseBody.await();
                        } catch (InterruptedException interrupted) {
                            Thread.currentThread().interrupt();
                            throw new IOException(interrupted);
                        }
                    }
                    exchange.getResponseBody().write(data);
                }
            });
            server.start();
        }

        GeminiAssistantProvider provider() {
            return new GeminiAssistantProvider(json, KEY, MODEL, HttpUrl.get("http://127.0.0.1:" + server.getAddress().getPort()));
        }

        GeminiAssistantProvider provider(Duration timeout) {
            return new GeminiAssistantProvider(json, KEY, MODEL, HttpUrl.get("http://127.0.0.1:" + server.getAddress().getPort()), timeout);
        }

        @Override public void close() {
            releaseBody.countDown();
            server.stop(0);
        }
    }
}
