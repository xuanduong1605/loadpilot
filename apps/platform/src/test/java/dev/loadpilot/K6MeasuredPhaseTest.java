package dev.loadpilot;

import com.fasterxml.jackson.databind.*;
import com.sun.net.httpserver.HttpServer;
import dev.loadpilot.experiments.*;
import dev.loadpilot.integrations.k6.*;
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
        var late = new K6TerminalSummary.Measured(POD.plusSeconds(900).toEpochMilli(), 1L, 1L, 0L, 1L, 0L, 0L, 1L, times());
        assertThat(window(late, 1L, 0L, 150_000d, 50).complete()).isFalse();
        var none = window(new K6TerminalSummary.Measured(POD.plusSeconds(1).toEpochMilli(), null, 0L, 0L, 0L, 0L, 0L, 5L, null), 0L, 0L, 150_000d, 50);
        assertThat(none.totalRequests()).isZero();
        assertThat(none.p95LatencyMs()).isNull();
    }

    @Test
    void streamsRawSamplesOnlyAtRatesTheLiveViewCanRead() throws Exception {
        assertThat(arguments(5)).contains("--out", "json=-");
        assertThat(arguments(6)).doesNotContain("--out", "json=-").contains("--log-output=none", "/input/entry.js");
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
                      const r = http.get('%s/ok', { timeout: 1000, redirects: 0 });
                      check(r, { ok: (x) => x.status === 200 });
                      if (__ITER %% 4 === 0) http.get('%s/fail', { timeout: 1000, redirects: 0 });
                    }
                    """.formatted(base, base);
            var started = Instant.now();
            var fixture = fixture(40, 5, 2, 3, source, started);
            var plan = plans.planner.construct(fixture.snapshot(), fixture.ticket(), plans.policy, plans.destination, started);
            Path result = dir.resolve("result.json"), raw = dir.resolve("raw.json");
            Files.writeString(dir.resolve("scenario.js"), source);
            Files.writeString(dir.resolve("options.json"), plan.optionsJson());
            Files.writeString(dir.resolve("entry.js"), plan.files().getData().get("entry.js").replace(K6TerminalSummary.PATH, result.toString().replace('\\', '/')));
            var command = new ProcessBuilder(System.getenv("TEST_K6_EXECUTABLE"), "--log-output=none", "run", "--quiet", "--no-usage-report",
                    "--out", "json=" + raw, "--config", dir.resolve("options.json").toString(), dir.resolve("entry.js").toString()).redirectErrorStream(true);
            var child = command.start();
            try {
                if (!child.waitFor(30, TimeUnit.SECONDS)) throw new AssertionError("k6 did not finish.");
                assertThat(child.exitValue()).as(new String(child.getInputStream().readNBytes(4000))).isZero();
            } finally { if (child.isAlive()) child.destroyForcibly(); }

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
            for (var pair : Map.of(.90, window.p90LatencyMs(), .95, window.p95LatencyMs(), .99, window.p99LatencyMs()).entrySet()) {
                double at = pair.getKey() * (times.size() - 1);
                int low = (int) Math.floor(at), high = (int) Math.ceil(at);
                assertThat(pair.getValue()).isCloseTo(times.get(low) + (times.get(high) - times.get(low)) * (at - low), within(1e-6));
            }
        } finally { server.stop(0); workers.shutdownNow(); }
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
        return new K6TerminalSummary.Measured(POD.plusSeconds(1).toEpochMilli(), started, requests, failed, iterations, 0L, 0L, 5L, times());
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
