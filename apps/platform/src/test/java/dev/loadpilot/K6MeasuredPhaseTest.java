package dev.loadpilot;

import com.fasterxml.jackson.databind.*;
import com.sun.net.httpserver.HttpServer;
import dev.loadpilot.experiments.*;
import dev.loadpilot.integrations.k6.*;
import dev.loadpilot.measurements.EndpointResult;
import dev.loadpilot.scenarios.*;
import java.net.*;
import java.nio.file.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.api.io.TempDir;
import static org.assertj.core.api.Assertions.*;

class K6MeasuredPhaseTest {
    private static final Instant POD = Instant.parse("2026-12-24T03:00:00Z");
    private final ObjectMapper json = new ObjectMapper();
    private final K6JobPlanTest plans = new K6JobPlanTest();

    @Test
    void turnsTheSummaryIntoOneCompleteWindowAtAnyLoad() {
        var window = window(measured(120_000L, 120_000L, 600L, 120_000L), 200_000L, 0L, 150_000d, 1000);
        assertThat(window.complete()).isTrue();
        assertThat(window.windowStartAt()).isEqualTo(POD.plusSeconds(31));
        assertThat(window.windowEndAt()).isEqualTo(POD.plusSeconds(151));
        assertThat(window.coverageRatio()).isEqualTo(1);
        var evidence = window.toEvidence(UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(), 120, 1000d, "iterations/s", POD.plusSeconds(200));
        assertThat(evidence.source()).isEqualTo("k6 summary (post-warm-up)");
        assertThat(evidence.errorRatio()).isEqualTo(.005);
        assertThat(evidence.achievedLoadRate()).isEqualTo(1000);
        assertThat(evidence.p95LatencyMs()).isEqualTo(30);
        assertThat(evidence.freshnessSeconds()).isZero();
    }

    @Test
    void countsOnlyTheDropsThatWereDueInsideTheWindow() {
        assertThat(window(measured(5400L, 5400L, 0L, 5400L), 9000L, 700L, 150_000d, 50).droppedIterations()).isEqualTo(600);
        assertThat(window(measured(5999L, 5999L, 0L, 5999L), 9000L, 0L, 150_000d, 50).droppedIterations()).isZero();
        assertThat(window(measured(5400L, 5400L, 0L, 5400L), 9000L, 20L, 150_000d, 50).droppedIterations()).isEqualTo(20);
    }

    @Test
    void neverCallsAShortOrContradictoryWindowComplete() {
        var stopped = window(measured(1000L, 1000L, 0L, 1000L), 2000L, 0L, 60_000d, 50, 60);
        assertThat(stopped.coverageRatio()).isEqualTo(.25);
        assertThat(window(measured(10L, 10L, 11L, 10L), 20L, 0L, 150_000d, 50).complete()).isFalse();
        assertThat(window(measured(9L, 10L, 0L, 10L), 20L, 0L, 150_000d, 50).complete()).isFalse();
        assertThat(window(measured(30L, 30L, 0L, 30L), 20L, 0L, 150_000d, 50).complete()).isFalse();
        var late = new K6TerminalSummary.Measured(POD.plusSeconds(900).toEpochMilli(), 1L, 1L, 0L, 1L, 0L, 0L, 1L, times(), List.of());
        assertThat(window(late, 1L, 0L, 150_000d, 50).complete()).isFalse();
        var none = window(new K6TerminalSummary.Measured(POD.plusSeconds(1).toEpochMilli(), null, 0L, 0L, 0L, 0L, 0L, 5L, null, List.of()), 0L, 0L, 150_000d, 50);
        assertThat(none.totalRequests()).isZero();
        assertThat(none.p95LatencyMs()).isNull();
    }

    @Test
    void streamsRawSamplesOnlyAtRatesTheLiveViewCanRead() throws Exception {
        assertThat(arguments(5)).contains("--out", "json=-");
        assertThat(arguments(6)).doesNotContain("--out", "json=-").contains("--log-output=none", "/input/entry.js");
    }

    /** Login and checkout with the worker files; the password may reach only the service. */
    @Test
    @EnabledIfEnvironmentVariable(named = "TEST_K6_EXECUTABLE", matches = ".+")
    void realK6LogsInWithTheMountedAccountAndLeavesNoTraceOfIt(@TempDir Path dir) throws Exception {
        String password = "p4ss \"word\\ " + UUID.randomUUID(), token = "token-" + UUID.randomUUID();
        var orders = new java.util.concurrent.atomic.AtomicInteger();
        var refused = new java.util.concurrent.atomic.AtomicInteger();
        var server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        server.createContext("/login", exchange -> {
            try (exchange) {
                var body = json.readTree(exchange.getRequestBody().readAllBytes());
                boolean known = "tester".equals(body.path("username").asText()) && password.equals(body.path("password").asText());
                byte[] answer = (known ? "{\"token\":\"" + token + "\"}" : "{}").getBytes();
                exchange.sendResponseHeaders(known ? 200 : 401, answer.length);
                exchange.getResponseBody().write(answer);
            }
        });
        server.createContext("/checkout", exchange -> {
            try (exchange) {
                boolean allowed = ("Bearer " + token).equals(exchange.getRequestHeaders().getFirst("Authorization"));
                (allowed ? orders : refused).incrementAndGet();
                exchange.sendResponseHeaders(allowed ? 201 : 401, -1);
            }
        });
        server.start();
        try {
            String base = "http://127.0.0.1:" + server.getAddress().getPort();
            String source = """
                    import http from 'k6/http';
                    import { check } from 'k6';
                    import { account } from './account.js';
                    export default function () {
                      const login = http.post('%s/login', JSON.stringify({ username: account.username, password: account.password }),
                        { timeout: 1000, redirects: 0, responseType: 'text', tags: { name: 'POST /login' } });
                      if (!check(login, { 'logged in': (r) => r.status === 200 })) return;
                      const token = login.json('token');
                      http.post('%s/checkout', null, { timeout: 1000, redirects: 0, headers: { Authorization: `Bearer ${token}` }, tags: { name: 'POST /checkout' } });
                    }
                    """.formatted(base, base);
            Files.createDirectories(dir.resolve("account"));
            Files.writeString(dir.resolve("account/username"), "tester\n");
            Files.writeString(dir.resolve("account/password"), password);
            var started = Instant.now();
            var fixture = fixture(5, 3, 1, 2, source, started);
            var plan = plans.planner.construct(fixture.snapshot(), fixture.ticket(), plans.policy, plans.destination, started);
            String output = runWorker(plan, dir, source, 0);
            var summary = new K6TerminalSummary(json).parse(Files.readString(dir.resolve("result.json")), fixture.ticket(), plan.job());
            assertThat(K6MeasuredPhase.endpoints(summary, source)).extracting(EndpointResult::name, EndpointResult::failed).containsExactly(tuple("POST /login", 0L), tuple("POST /checkout", 0L));
            assertThat(orders.get()).isBetween(13, 16);
            assertThat(refused.get()).isZero();
            for (String text : List.of(output, Files.readString(dir.resolve("raw.json")), Files.readString(dir.resolve("result.json")), json.writeValueAsString(plan.files().getData()), io.kubernetes.client.openapi.JSON.serialize(plan.job())))
                assertThat(text).doesNotContain(password.substring(password.length() - 36), token, "tester");

            Files.delete(dir.resolve("account/password"));
            Files.delete(dir.resolve("result.json"));
            orders.set(0);
            runWorker(plan, dir, source, 108);
            var missing = new K6TerminalSummary(json).parse(Files.readString(dir.resolve("result.json")), fixture.ticket(), plan.job());
            assertThat(missing.measured().scenarioStart()).isNull();
            assertThat(missing.httpRequests()).isIn(null, 0L);
        } finally { server.stop(0); }
    }

    @Test
    void mountsTheAccountOfTheReviewedServiceOnlyWhenTheScriptUsesIt() throws Exception {
        var with = fixture(5, 20, 5, 15, "import { account } from './account.js'; export default function() {}", plans.now);
        var plan = plans.planner.construct(with.snapshot(), with.ticket(), plans.policy, plans.destination, plans.now);
        var pod = plan.job().getSpec().getTemplate().getSpec();
        assertThat(pod.getVolumes()).hasSize(3);
        assertThat(pod.getVolumes().get(2).getSecret().getSecretName()).isEqualTo("loadpilot-account-" + with.snapshot().inputs().target().id());
        assertThat(pod.getContainers().getFirst().getVolumeMounts().get(2).getReadOnly()).isTrue();
        assertThat(plan.files().getData()).containsKey("account.js");
        var without = fixture(5, 20, 5, 15, "export default function() {}", plans.now);
        plan = plans.planner.construct(without.snapshot(), without.ticket(), plans.policy, plans.destination, plans.now);
        assertThat(plan.job().getSpec().getTemplate().getSpec().getVolumes()).hasSize(2);
        assertThat(plan.files().getData()).containsOnlyKeys("scenario.js", "entry.js", "options.json");
    }

    private static String runWorker(K6JobPlan.Plan plan, Path dir, String source, int expectedExit) throws Exception {
        Path result = dir.resolve("result.json"), raw = dir.resolve("raw.json");
        Files.writeString(dir.resolve("scenario.js"), source);
        Files.writeString(dir.resolve("options.json"), plan.optionsJson());
        Files.writeString(dir.resolve("entry.js"), plan.files().getData().get("entry.js").replace(K6TerminalSummary.PATH, result.toString().replace('\\', '/')));
        if (plan.files().getData().containsKey("account.js"))
            Files.writeString(dir.resolve("account.js"), plan.files().getData().get("account.js").replace("'/account/'", "'" + dir.resolve("account").toUri().getPath() + "/'"));
        var child = new ProcessBuilder(System.getenv("TEST_K6_EXECUTABLE"), "--log-output=none", "run", "--quiet", "--no-usage-report",
                "--out", "json=" + raw, "--config", dir.resolve("options.json").toString(), dir.resolve("entry.js").toString()).redirectErrorStream(true).start();
        try {
            if (!child.waitFor(30, TimeUnit.SECONDS)) throw new AssertionError("k6 did not finish.");
            String output = new String(child.getInputStream().readAllBytes());
            assertThat(child.exitValue()).as(output).isEqualTo(expectedExit);
            return output;
        } finally { if (child.isAlive()) child.destroyForcibly(); }
    }

    /** Runs the exact worker files. The load is a few hundred requests to a server inside this test. */
    @Test
    @EnabledIfEnvironmentVariable(named = "TEST_K6_EXECUTABLE", matches = ".+")
    void realK6MeasuresTheSameNumbersAsItsRawSamples(@TempDir Path dir) throws Exception {
        var server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        var workers = Executors.newFixedThreadPool(16);
        server.setExecutor(workers);
        server.createContext("/", exchange -> {
            try (exchange) {
                Thread.sleep(ThreadLocalRandom.current().nextInt(2, 12));
                exchange.sendResponseHeaders(exchange.getRequestURI().getPath().equals("/fail") ? 500 : 200, -1);
            } catch (InterruptedException stopped) { Thread.currentThread().interrupt(); }
        });
        server.start();
        try {
            String base = "http://127.0.0.1:" + server.getAddress().getPort();
            String source = """
                    import http from 'k6/http';
                    import { check } from 'k6';
                    export default function () {
                      const id = 1 + __ITER %% 3;
                      const r = http.get(`%s/ok/${id}`, { timeout: 1000, redirects: 0, tags: { step: 'one', name: 'GET /ok/{id}?a=b&c' } });
                      check(r, { ok: (x) => x.status === 200 });
                      if (__ITER %% 4 === 0) http.get('%s/fail', { timeout: 1000, redirects: 0, tags: { "name": "GET /fail" } });
                      if (__ITER %% 5 === 0) http.head('%s/plain', { timeout: 1000, redirects: 0 });
                      if (__ITER < 0) http.get('%s/never', { timeout: 1000, redirects: 0, tags: { name: 'GET /never' } });
                    }
                    """.formatted(base, base, base, base);
            var started = Instant.now();
            var fixture = fixture(40, 5, 2, 3, source, started);
            var plan = plans.planner.construct(fixture.snapshot(), fixture.ticket(), plans.policy, plans.destination, started);
            Path result = dir.resolve("result.json"), raw = dir.resolve("raw.json");
            runWorker(plan, dir, source, 0);

            String message = Files.readString(result);
            var summary = new K6TerminalSummary(json).parse(message, fixture.ticket(), plan.job());
            var window = K6MeasuredPhase.window(summary, started, Instant.now(), 2, 3, 40);
            var points = new ArrayList<JsonNode>();
            for (String line : Files.readAllLines(raw)) {
                var point = json.readTree(line);
                if ("Point".equals(point.path("type").asText()) && "measured".equals(point.at("/data/tags/loadpilot_phase").asText())) points.add(point);
            }
            var times = points.stream().filter(p -> p.path("metric").asText().equals("http_req_duration")).map(p -> p.at("/data/value").asDouble()).sorted().toList();
            assertThat(window.complete()).as(window.note()).isTrue();
            assertThat(window.coverageRatio()).isEqualTo(1);
            assertThat(window.iterations()).isBetween(115L, 121L);
            assertThat(window.totalRequests()).isEqualTo(times.size()).isGreaterThan(window.iterations());
            assertThat(window.failedRequests()).isEqualTo(points.stream().filter(p -> p.path("metric").asText().equals("http_req_duration") && p.at("/data/tags/status").asText().equals("500")).count()).isPositive();
            assertThat(window.checksPassed()).isEqualTo(window.iterations());
            assertThat(window.droppedIterations()).isZero();
            for (var pair : Map.of(.90, window.p90LatencyMs(), .95, window.p95LatencyMs(), .99, window.p99LatencyMs()).entrySet())
                assertThat(pair.getValue()).isCloseTo(percentile(times, pair.getKey()), within(1e-6));

            var rows = K6MeasuredPhase.endpoints(summary, source);
            assertThat(rows).extracting(EndpointResult::name).containsExactly("GET /ok/{id}?a=b&c", "GET /fail", "GET /never", "Other requests");
            assertThat(rows.stream().mapToLong(EndpointResult::requests).sum()).isEqualTo(window.totalRequests());
            assertThat(rows.stream().mapToLong(EndpointResult::failed).sum()).isEqualTo(window.failedRequests());
            for (var row : rows.subList(0, 2)) {
                var own = points.stream().filter(p -> p.path("metric").asText().equals("http_req_duration") && p.at("/data/tags/name").asText().equals(row.name()))
                        .map(p -> p.at("/data/value").asDouble()).sorted().toList();
                assertThat(row.requests()).isEqualTo(own.size()).isPositive();
                assertThat(row.p50LatencyMs()).isCloseTo(percentile(own, .5), within(.0006));
                assertThat(row.p95LatencyMs()).isCloseTo(percentile(own, .95), within(.0006));
                assertThat(row.p99LatencyMs()).isCloseTo(percentile(own, .99), within(.0006));
                assertThat(row.maximumLatencyMs()).isCloseTo(own.getLast(), within(.0006));
            }
            assertThat(rows.get(1).failed()).isEqualTo(rows.get(1).requests());
            assertThat(rows.get(2)).isEqualTo(new EndpointResult("GET /never", 0, 0, null, null, null, null));
            assertThat(rows.get(3).requests()).isPositive();
            assertThat(rows.get(3).p95LatencyMs()).isNull();
        } finally { server.stop(0); workers.shutdownNow(); }
    }

    @Test
    void readsRequestNamesFromTheScriptAndSkipsNamesK6CannotKeepApart() {
        assertThat(K6MeasuredPhase.endpointNames("""
                http.get('http://a/', { tags: { name: 'GET /a/{id}' }, timeout: 1 });
                http.get('http://a/', { tags: {kind:"x", 'name':"HEAD /b?x=1&y=2" } });
                http.get('http://a/', { tags: { name: 'GET /a/{id}' } });
                http.get('http://a/', { tags: { name: 'one, two' } });
                http.get('http://a/', { tags: { name: ' space' } });
                http.get('http://a/', { tags: { name: 'Other requests' } });
                http.get('http://a/', { tags: { step: 'no name' } });
                check(r, { name: 'not a tag' });
                """)).containsExactly("GET /a/{id}", "HEAD /b?x=1&y=2");
        var many = new StringBuilder();
        for (int i = 0; i < 40; i++) many.append("tags: { name: 'n").append(i).append("' }\n");
        assertThat(K6MeasuredPhase.endpointNames(many.toString())).hasSize(K6MeasuredPhase.MAXIMUM_ENDPOINTS);
    }

    @Test
    void theLargestSummaryFitsAndContradictoryRowsAreNotShown() throws Exception {
        var wide = new K6TerminalSummary.DurationMs(12345.123456789012, 59999.123456789012, 12345.123456789012, 12345.123456789012, 12345.123456789012, 12345.123456789012, 12345.123456789012);
        var row = new K6TerminalSummary.Endpoint(99_999_999L, 99_999_999L, 12345.123, 23456.123, 34567.123, 59999.123);
        var measured = new K6TerminalSummary.Measured(POD.toEpochMilli(), 99_999_999L, 99_999_999L, 99_999_999L, 99_999_999L, 99_999_999L, 99_999_999L, 9999L, wide, Collections.nCopies(K6MeasuredPhase.MAXIMUM_ENDPOINTS, row));
        var largest = new K6TerminalSummary.Summary(K6TerminalSummary.SCHEMA, UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(), "a".repeat(64), "b".repeat(64),
                3600000.1234567, 99_999_999L, 0.123456789012345678, 99_999_999L, 99_999_999L, wide, measured);
        assertThat(json.writeValueAsBytes(largest).length).isLessThan(K6TerminalSummary.MAX_BYTES);
        String source = "tags: { name: 'one' } tags: { name: 'two' }";
        assertThat(K6MeasuredPhase.endpoints(summary(100, 5, 60, 50), source)).isNull();
        assertThat(K6MeasuredPhase.endpoints(summary(100, 5, 60, 30), "tags: { name: 'one' }")).isNull();
        assertThat(K6MeasuredPhase.endpoints(summary(100, 5, 60, 30), source)).extracting(EndpointResult::requests).containsExactly(60L, 30L, 10L);
        assertThat(K6MeasuredPhase.endpoints(summary(90, 5, 60, 30), source)).isNull();
        assertThat(K6MeasuredPhase.endpoints(summary(90, 0, 60, 30), source)).hasSize(2);
    }

    private static K6TerminalSummary.Summary summary(long requests, long failed, long first, long second) {
        var rows = List.of(new K6TerminalSummary.Endpoint(first, 0, 1d, 2d, 3d, 4d), new K6TerminalSummary.Endpoint(second, 0, 1d, 2d, 3d, 4d));
        return new K6TerminalSummary.Summary(K6TerminalSummary.SCHEMA, UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(), "a", "b", 150_000d, requests, 0d, requests, 0L, times(),
                new K6TerminalSummary.Measured(POD.toEpochMilli(), requests, requests, failed, requests, 0L, 0L, 5L, times(), rows));
    }

    private static double percentile(List<Double> sorted, double share) {
        double at = share * (sorted.size() - 1);
        int low = (int) Math.floor(at), high = (int) Math.ceil(at);
        return sorted.get(low) + (sorted.get(high) - sorted.get(low)) * (at - low);
    }

    private List<String> arguments(int rate) throws Exception {
        var fixture = fixture(rate, 20, 5, 15, "export default function() {}", plans.now);
        return plans.planner.construct(fixture.snapshot(), fixture.ticket(), plans.policy, plans.destination, plans.now)
                .job().getSpec().getTemplate().getSpec().getContainers().getFirst().getArgs();
    }

    private K6JobPlanTest.Fixture fixture(int rate, int duration, int warmup, int measurement, String source, Instant now) throws Exception {
        var profile = new LoadProfile(LoadProfile.Mode.SINGLE_RUN, LoadProfile.Shape.STEADY, rate, List.of(new LoadProfile.Stage(duration, rate)), measurement);
        var first = plans.fixture(profile, source);
        var i = first.snapshot().inputs();
        var settings = new ExperimentSettingsApi.Settings(1, 100, duration, warmup, 300, .01, 1, 2, 60);
        var bounds = new ExecutionBounds(null, 10, 10, 1, 250, 128, 1000, 10, 2, 1);
        int maximum = duration + 12;
        var inputs = new ExperimentSnapshots.Inputs(i.schemaVersion(), i.draftId(), i.draftRevision(), i.mode(), i.target(), i.scenario(), settings, i.loadUnit(),
                i.executor(), measurement, i.sloOperator(), bounds, (long) maximum, i.reservedAttemptsPerLoad(), profile, rate, i.sloPolicy());
        var time = now.atOffset(ZoneOffset.UTC);
        var t = first.ticket();
        return new K6JobPlanTest.Fixture(new ExperimentSnapshots.Snapshot(first.snapshot().id(), inputs, first.snapshot().sha256(), "admin", time, true, false),
                new RunDispatch.Ticket(t.runId(), t.snapshotId(), t.revision(), t.attemptId(), t.shardId(), t.submitOperationId(), t.workerName(), maximum, time.plusSeconds(60), time));
    }

    private static K6TerminalSummary.DurationMs times() { return new K6TerminalSummary.DurationMs(1d, 90d, 12d, 10d, 20d, 30d, 40d); }

    private static K6TerminalSummary.Measured measured(Long started, Long requests, Long failed, Long iterations) {
        return new K6TerminalSummary.Measured(POD.plusSeconds(1).toEpochMilli(), started, requests, failed, iterations, 0L, 0L, 5L, times(), List.of());
    }

    private static K6MeasurementWindow.ParsedWindow window(K6TerminalSummary.Measured measured, long allRequests, long dropped, double duration, int rate) {
        return window(measured, allRequests, dropped, duration, rate, 155);
    }

    private static K6MeasurementWindow.ParsedWindow window(K6TerminalSummary.Measured measured, long allRequests, long dropped, double duration, int rate, int podSeconds) {
        var summary = new K6TerminalSummary.Summary(K6TerminalSummary.SCHEMA, UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(), "a", "b",
                duration, allRequests, 0d, allRequests, dropped, times(), measured);
        return K6MeasuredPhase.window(summary, POD, POD.plusSeconds(podSeconds), 30, 120, rate);
    }
}
