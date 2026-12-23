package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.experiments.SloPolicy;
import dev.loadpilot.integrations.k6.K6MeasurementWindow;
import dev.loadpilot.measurements.*;
import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;

class K6MeasurementWindowTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test
    void warmupSpikeExcludedLeavesHealthyPostWarmupVerdictPass() {
        Instant t0 = Instant.parse("2026-12-13T10:00:00Z");
        StringBuilder log = new StringBuilder();
        // 10s warm-up with huge 500ms spike (MUST be excluded!)
        for (int s = 0; s < 10; s++) {
            appendHttp(log, t0.plusSeconds(s), 200, 0, 500.0);
            appendIter(log, t0.plusSeconds(s));
        }
        // 30s measurement window [10s..40s): 90 fast requests (3/s, 3.0..4.5 ms) -> p99 <= 5ms PASS!
        for (int s = 10; s < 40; s++) {
            for (int j = 0; j < 3; j++) {
                Instant ts = t0.plusSeconds(s).plusMillis(j * 300L);
                appendHttp(log, ts, 200, 0, 3.0 + (j * 0.5));
                appendIter(log, ts);
            }
        }

        var parsed = new K6MeasurementWindow(JSON).parse(log.toString(), t0, t0.plusSeconds(40), 10, 30);
        assertThat(parsed.complete()).isTrue();
        assertThat(parsed.totalRequests()).isEqualTo(90L);
        assertThat(parsed.failedRequests()).isZero();
        assertThat(parsed.droppedIterations()).isZero();
        assertThat(parsed.p99LatencyMs()).isLessThanOrEqualTo(5.0);

        var evidence = parsed.toEvidence(UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(),
                30, 3.0, "iterations/s", t0.plusSeconds(42));
        var p99Policy = new SloPolicy(SloPolicy.Percentile.P99, 5, 0.005,
                SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR, null, null, null, List.of());
        var verdict = SloEvaluator.evaluate(p99Policy, evidence, ValidityPolicy.defaults());
        assertThat(verdict.outcome()).isEqualTo(SloVerdict.Outcome.PASS);
        assertThat(verdict.validity().warmupExcluded()).isTrue();
    }

    @Test
    void postWarmupP99BreachYieldsFailAndTruncatedWindowYieldsInsufficientData() {
        Instant t0 = Instant.parse("2026-12-13T10:00:00Z");
        StringBuilder log = new StringBuilder();
        for (int s = 0; s < 10; s++) appendHttp(log, t0.plusSeconds(s), 200, 0, 2.0);
        for (int s = 10; s < 40; s++) {
            appendHttp(log, t0.plusSeconds(s), 200, 0, s == 35 ? 25.0 : 3.0);
            appendIter(log, t0.plusSeconds(s));
        }

        var parsed = new K6MeasurementWindow(JSON).parse(log.toString(), t0, t0.plusSeconds(40), 10, 30);
        var evidence = parsed.toEvidence(UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(),
                30, 1.0, "iterations/s", t0.plusSeconds(41));
        var p99Policy = new SloPolicy(SloPolicy.Percentile.P99, 5, 0.005,
                SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR, null, null, null, List.of());
        assertThat(SloEvaluator.evaluate(p99Policy, evidence).outcome()).isEqualTo(SloVerdict.Outcome.FAIL);

        // Truncated log ending at 15s (only 5s of 30s window covered) -> INSUFFICIENT_DATA
        StringBuilder shortLog = new StringBuilder();
        for (int s = 0; s < 15; s++) {
            appendHttp(shortLog, t0.plusSeconds(s), 200, 0, 2.0);
            appendIter(shortLog, t0.plusSeconds(s));
        }
        var partial = new K6MeasurementWindow(JSON).parse(shortLog.toString(), t0, t0.plusSeconds(15), 10, 30);
        assertThat(partial.coverageRatio()).isLessThan(0.5);
        var partialEv = partial.toEvidence(UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(),
                30, 1.0, "iterations/s", t0.plusSeconds(16));
        assertThat(SloEvaluator.evaluate(p99Policy, partialEv).outcome()).isEqualTo(SloVerdict.Outcome.INSUFFICIENT_DATA);
    }

    @Test
    void acceptsEmptyStringErrorCodeAndDelayedCollectionAndRejectsOversizedLines() {
        Instant t0 = Instant.parse("2026-12-13T10:00:00Z");
        StringBuilder log = new StringBuilder();
        for (int s = 0; s < 35; s++) {
            Instant ts = t0.plusSeconds(s);
            log.append(ts).append(" {\"type\":\"Point\",\"metric\":\"http_reqs\",\"data\":{\"time\":\"").append(ts)
                    .append("\",\"value\":1,\"tags\":{\"scenario\":\"trial\",\"status\":\"200\",\"error_code\":\"\"}}}\n");
            log.append(ts).append(" {\"type\":\"Point\",\"metric\":\"http_req_duration\",\"data\":{\"time\":\"").append(ts)
                    .append("\",\"value\":3.2,\"tags\":{\"scenario\":\"trial\",\"status\":\"200\",\"error_code\":\"\"}}}\n");
            appendIter(log, ts);
        }

        var parsed = new K6MeasurementWindow(JSON).parse(log.toString(), t0, t0.plusSeconds(35), 5, 30);
        assertThat(parsed.complete()).isTrue();
        assertThat(parsed.totalRequests()).isEqualTo(30L);
        assertThat(parsed.failedRequests()).isZero();

        // Delayed collection (+10 min after pod exit) must not invalidate a complete terminated-pod stream.
        var evidence = parsed.toEvidence(UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(),
                30, 1.0, "iterations/s", t0.plusSeconds(635));
        assertThat(evidence.freshnessSeconds()).isZero();
        var policy = new SloPolicy(SloPolicy.Percentile.P99, 5, 0.01,
                SloPolicy.SuccessDefinition.HTTP_200_399_WITHOUT_TRANSPORT_ERROR, null, null, null, List.of());
        assertThat(SloEvaluator.evaluate(policy, evidence).outcome()).isEqualTo(SloVerdict.Outcome.PASS);

        // Oversized line (> 16384 chars) fails closed to incomplete.
        String hugeLine = "{\"type\":\"Point\",\"pad\":\"" + "x".repeat(K6MeasurementWindow.MAX_LINE_CHARS + 10) + "\"}\n";
        assertThat(new K6MeasurementWindow(JSON).parse(hugeLine, t0, t0.plusSeconds(35), 5, 30).complete()).isFalse();
    }

    @Test
    void readsCreatedVirtualUsersFromTheWindowEvenWithoutAScenarioTag() {
        Instant t0 = Instant.parse("2026-12-14T10:00:00Z");
        StringBuilder log = new StringBuilder();
        for (int s = 0; s < 35; s++) {
            Instant ts = t0.plusSeconds(s);
            appendHttp(log, ts, 200, 0, 2.0);
            appendIter(log, ts);
            // Real k6 output: the gauges carry no scenario tag, and "vus" can read below the peak.
            log.append("{\"metric\":\"vus\",\"type\":\"Point\",\"data\":{\"time\":\"").append(ts).append("\",\"value\":3,\"tags\":{}}}\n");
            log.append("{\"metric\":\"vus_max\",\"type\":\"Point\",\"data\":{\"time\":\"").append(ts).append("\",\"value\":").append(s < 5 ? 9 : 4).append(",\"tags\":{}}}\n");
        }
        var parsed = new K6MeasurementWindow(JSON).parse(log.toString(), t0, t0.plusSeconds(35), 5, 30);
        assertThat(parsed.complete()).isTrue();
        assertThat(parsed.totalRequests()).isEqualTo(30L);
        assertThat(parsed.peakAllocatedVUs()).isEqualTo(4L);
    }

    @Test
    void preservesExactLargeDroppedIterationsWithoutCappingAtOneThousand() {
        Instant t0 = Instant.parse("2026-12-14T10:00:00Z");
        StringBuilder log = new StringBuilder();
        for (int s = 0; s < 35; s++) {
            Instant ts = t0.plusSeconds(s);
            appendHttp(log, ts, 200, 0, 2.0);
            appendIter(log, ts);
        }
        // Single point reporting 2500 dropped iterations during measurement window + 500 during warm-up (excluded).
        log.append(t0.plusSeconds(2)).append(" {\"type\":\"Point\",\"metric\":\"dropped_iterations\",\"data\":{\"time\":\"")
                .append(t0.plusSeconds(2)).append("\",\"value\":500,\"tags\":{\"scenario\":\"trial\"}}}\n");
        log.append(t0.plusSeconds(15)).append(" {\"type\":\"Point\",\"metric\":\"dropped_iterations\",\"data\":{\"time\":\"")
                .append(t0.plusSeconds(15)).append("\",\"value\":2500,\"tags\":{\"scenario\":\"trial\"}}}\n");

        var parsed = new K6MeasurementWindow(JSON).parse(log.toString(), t0, t0.plusSeconds(35), 5, 30);
        assertThat(parsed.complete()).isTrue();
        assertThat(parsed.droppedIterations()).isEqualTo(2500L);
    }

    private static void appendHttp(StringBuilder sb, Instant ts, int status, int err, double ms) {
        sb.append(ts).append(" {\"type\":\"Point\",\"metric\":\"http_reqs\",\"data\":{\"time\":\"").append(ts)
                .append("\",\"value\":1,\"tags\":{\"scenario\":\"trial\",\"status\":\"").append(status)
                .append("\",\"error_code\":\"").append(err).append("\"}}}\n");
        sb.append(ts).append(" {\"type\":\"Point\",\"metric\":\"http_req_duration\",\"data\":{\"time\":\"").append(ts)
                .append("\",\"value\":").append(ms).append(",\"tags\":{\"scenario\":\"trial\",\"status\":\"").append(status)
                .append("\",\"error_code\":\"").append(err).append("\"}}}\n");
    }

    private static void appendIter(StringBuilder sb, Instant ts) {
        sb.append(ts).append(" {\"type\":\"Point\",\"metric\":\"iterations\",\"data\":{\"time\":\"").append(ts)
                .append("\",\"value\":1,\"tags\":{\"scenario\":\"trial\"}}}\n");
    }
}
