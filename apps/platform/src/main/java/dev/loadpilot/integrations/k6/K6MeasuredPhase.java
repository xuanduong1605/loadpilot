package dev.loadpilot.integrations.k6;

import dev.loadpilot.measurements.EndpointResult;
import java.time.*;
import java.util.*;
import java.util.regex.Pattern;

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

    /** Keeps the summary inside Kubernetes' 4096-byte limit. Further names are counted as other requests. */
    public static final int MAXIMUM_ENDPOINTS = 15;
    // The execution policy only accepts literal tag objects with literal text, so the names can be read from the source.
    private static final String TEXT = "(?:'[^'\\\\\\n]*+'|\"[^\"\\\\\\n]*+\")";
    private static final Pattern NAME_TAG = Pattern.compile("\\btags\\s*+:\\s*+\\{\\s*+(?:(?!['\"]?name['\"]?\\s*+:)[\\w'\"-]++\\s*+:\\s*+" + TEXT + "\\s*+,\\s*+)*+['\"]?name['\"]?\\s*+:\\s*+(" + TEXT + ")");
    // k6 splits its result keys at commas and removes quotes and outer spaces.
    private static final Pattern SAFE_NAME = Pattern.compile("[\\p{L}\\p{M}\\p{N}!#-&(-+\\--@\\[\\]-_a-~ ]{1,128}");

    private K6MeasuredPhase() {}

    /** Request names in the approved script, in the order they first appear. */
    public static List<String> endpointNames(String source) {
        var names = new LinkedHashSet<String>();
        var tags = NAME_TAG.matcher(source);
        while (tags.find() && names.size() < MAXIMUM_ENDPOINTS) {
            String name = tags.group(1).substring(1, tags.group(1).length() - 1);
            if (name.equals(name.strip()) && !name.equals(EndpointResult.OTHER) && SAFE_NAME.matcher(name).matches()) names.add(name);
        }
        return List.copyOf(names);
    }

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
    static Map<String, List<String>> thresholds(List<String> endpoints) {
        var keep = new TreeMap<String, List<String>>();
        for (String metric : List.of("http_reqs", "http_req_failed", "http_req_duration", "iterations", "checks"))
            keep.put(metric + "{" + PHASE + "}", List.of());
        for (String name : endpoints) for (String metric : List.of("http_reqs", "http_req_failed", "http_req_duration"))
            keep.put(metric + "{" + PHASE + ",name:" + name + "}", List.of());
        return keep;
    }

    /** Part of the generated summary function; "metric" and "count" are defined there. */
    static String summary(String endpointsJson) {
        return """
                const phase = '{%s}';
                  result.measured = { scenarioStart: metric('loadpilot_scenario_start', 'value'), started: count('loadpilot_started'),
                    requests: count('http_reqs' + phase), failed: count('http_req_failed' + phase, 'passes'), iterations: count('iterations' + phase),
                    checksPassed: count('checks' + phase, 'passes'), checksFailed: count('checks' + phase, 'fails'),
                    maximumVUs: count('vus_max', 'max'), httpDurationMs: duration_of('http_req_duration' + phase) };
                  const short = (name, field) => { const value = metric(name, field); return value === null ? null : Math.round(value * 1000) / 1000; };
                  result.measured.endpoints = %s.map(name => {
                    const own = '{%s,name:' + name + '}', time = 'http_req_duration' + own, requests = count('http_reqs' + own) || 0;
                    return { requests, failed: count('http_req_failed' + own, 'passes') || 0, p50: requests ? short(time, 'med') : null,
                      p95: requests ? short(time, 'p(95)') : null, p99: requests ? short(time, 'p(99)') : null, max: requests ? short(time, 'max') : null };
                  });
                """.formatted(PHASE, endpointsJson, PHASE).strip();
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

    /** One row per name, and one for the rest, so the rows always add up to the run's requests. Null when nothing is named. */
    public static List<EndpointResult> endpoints(K6TerminalSummary.Summary summary, String source) {
        var names = endpointNames(source);
        var measured = summary.measured();
        if (names.isEmpty() || measured.endpoints() == null || measured.endpoints().size() != names.size()) return null;
        var rows = new ArrayList<EndpointResult>();
        long requests = value(measured.requests()), failed = value(measured.failed());
        for (int i = 0; i < names.size(); i++) {
            var e = measured.endpoints().get(i);
            rows.add(new EndpointResult(names.get(i), e.requests(), e.failed(), e.p50(), e.p95(), e.p99(), e.max()));
            requests -= e.requests();
            failed -= e.failed();
        }
        if (requests < 0 || failed < 0 || failed > requests) return null;
        if (requests > 0) rows.add(new EndpointResult(EndpointResult.OTHER, requests, failed, null, null, null, null));
        return rows;
    }

    private static long value(Long count) { return count == null ? 0 : count; }

    private static K6MeasurementWindow.ParsedWindow incomplete(Instant start, Instant from, Instant until, String note) {
        return new K6MeasurementWindow.ParsedWindow(start, from, until, 0, 0, 0, 0, 0, 0, 0, null, null, null, false, note, null, SOURCE);
    }
}
