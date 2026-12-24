package dev.loadpilot.integrations.k6;

import java.time.*;
import java.util.*;

/**
 * Lets k6 measure the post-warm-up window itself, so the evidence has a fixed size at any load.
 * The trusted entry file marks each iteration that starts inside the window; k6 keeps exact counts and
 * percentiles (R-7 over all samples) for the marked requests and returns them in the final summary.
 */
public final class K6MeasuredPhase {
    public static final String SOURCE = "k6 summary (post-warm-up)";
    private static final String PHASE = "loadpilot_phase:measured";
    /** Above this rate the raw stream is too large for the live view, and could fill the worker's small disk. */
    public static final int MAXIMUM_LIVE_RATE = 5;

    private K6MeasuredPhase() {}

    /** Loaded before the guard. Scripts cannot use these metric or tag names. */
    static String prelude() {
        return """
                import { Counter as LoadpilotCounter, Gauge as LoadpilotGauge } from 'k6/metrics';
                const loadpilotStarted = new LoadpilotCounter('loadpilot_started');
                const loadpilotScenarioStart = new LoadpilotGauge('loadpilot_scenario_start');
                let loadpilotStartSaved = false;
                """;
    }

    /** Runs right before each accepted iteration. Uses the guard's "now" and "started". */
    static String beforeIteration(int warmupSeconds, int measurementSeconds) {
        long from = warmupSeconds * 1000L, until = from + measurementSeconds * 1000L;
        return """
                const measured = now >= started + %d && now < started + %d;
                  platformExecution.vu.metrics.tags.loadpilot_phase = measured ? 'measured' : 'other';
                  if (!loadpilotStartSaved) { loadpilotScenarioStart.add(started); loadpilotStartSaved = true; }
                  if (measured) loadpilotStarted.add(1);
                """.formatted(from, until).strip();
    }

    /** Empty threshold lists only make k6 keep these numbers apart. They set no pass or fail limit. */
    static Map<String, List<String>> thresholds() {
        var keep = new TreeMap<String, List<String>>();
        for (String metric : List.of("http_reqs", "http_req_failed", "http_req_duration", "iterations", "checks"))
            keep.put(metric + "{" + PHASE + "}", List.of());
        return keep;
    }

    /** Part of the generated summary function; "metric" and "count" are defined there. */
    static String summary() {
        return """
                const phase = '{%s}';
                  result.measured = { scenarioStart: metric('loadpilot_scenario_start', 'value'), started: count('loadpilot_started'),
                    requests: count('http_reqs' + phase), failed: count('http_req_failed' + phase, 'passes'), iterations: count('iterations' + phase),
                    checksPassed: count('checks' + phase, 'passes'), checksFailed: count('checks' + phase, 'fails'),
                    maximumVUs: count('vus_max', 'max'), httpDurationMs: duration_of('http_req_duration' + phase) };
                """.formatted(PHASE).strip();
    }

    public static K6MeasurementWindow.ParsedWindow window(K6TerminalSummary.Summary summary, Instant podStartedAt, Instant podFinishedAt,
                                                          int warmupSeconds, int measurementSeconds, Integer requestedRate) {
        var m = summary.measured();
        Instant start = m.scenarioStart() == null ? null : Instant.ofEpochMilli(m.scenarioStart());
        boolean plausible = start != null && podStartedAt != null && podFinishedAt != null
                && !start.isBefore(podStartedAt.minusSeconds(2)) && !start.isAfter(podFinishedAt.plusSeconds(2));
        Instant from = plausible ? start.plusSeconds(warmupSeconds) : null, until = plausible ? from.plusSeconds(measurementSeconds) : null;
        if (!plausible) return incomplete(null, null, null, "k6 did not report when the load started.");
        Instant end = summary.durationMs() == null ? podFinishedAt : start.plusMillis(summary.durationMs().longValue());
        if (podFinishedAt.isAfter(end)) end = podFinishedAt;
        double covered = end.isAfter(from) ? Duration.between(from, end.isBefore(until) ? end : until).toMillis() : 0;
        double coverage = Math.max(0, Math.min(1, covered / (measurementSeconds * 1000d)));
        long requests = value(m.requests()), failed = value(m.failed()), iterations = value(m.iterations()), started = value(m.started());
        var times = m.httpDurationMs();
        if (failed > requests || iterations > started || summary.httpRequests() == null || requests > summary.httpRequests()
                || (requests > 0 && (times == null || times.p90() == null || times.p95() == null || times.p99() == null)))
            return incomplete(start, from, until, "The counts in the k6 summary do not match each other.");
        // k6 cannot mark a dropped iteration, so take what was planned for the window and did not start.
        long dropped = value(summary.droppedIterations());
        if (requestedRate != null) dropped = Math.min(dropped, Math.max(0, (long) requestedRate * measurementSeconds - started));
        return new K6MeasurementWindow.ParsedWindow(start, from, until, coverage, requests, failed, iterations, dropped,
                value(m.checksPassed()), value(m.checksFailed()), requests == 0 ? null : times.p90(), requests == 0 ? null : times.p95(),
                requests == 0 ? null : times.p99(), true, "k6 measured " + requests + " HTTP requests in post-warm-up window (" + measurementSeconds + " s).",
                m.maximumVUs(), SOURCE);
    }

    private static long value(Long count) { return count == null ? 0 : count; }

    private static K6MeasurementWindow.ParsedWindow incomplete(Instant start, Instant from, Instant until, String note) {
        return new K6MeasurementWindow.ParsedWindow(start, from, until, 0, 0, 0, 0, 0, 0, 0, null, null, null, false, note, null, SOURCE);
    }
}
