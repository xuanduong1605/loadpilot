package dev.loadpilot.integrations.k6;

import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.*;
import dev.loadpilot.measurements.MeasurementEvidence;
import java.nio.charset.StandardCharsets;
import java.time.*;
import java.util.*;

/**
 * Pure parser for bounded completed-pod k6 JSON log streams (--out json=-).
 * Extracts the exact reviewed post-warm-up measurement window [scenarioStart + warmup, windowEnd),
 * reconciles HTTP request/duration samples, computes exact R-7 p90/p95/p99 percentiles (never
 * averaged), counts fixture checks and dropped iterations, and builds MeasurementEvidence.
 */
public final class K6MeasurementWindow {
    public static final int MAX_LOG_BYTES = 4 * 1024 * 1024; // 4 MiB collection bound
    public static final int MAX_LINE_CHARS = 16384;
    public static final int MAX_SAMPLES = 250_000;
    public static final String SOURCE = "k6 JSON / completed Pod log (post-warm-up)";
    public static final String SCOPE = "MEASUREMENT_WINDOW_EXCLUDING_WARMUP";

    public record ParsedWindow(
            Instant scenarioStartAt,
            Instant windowStartAt,
            Instant windowEndAt,
            double coverageRatio,
            long totalRequests,
            long failedRequests,
            long iterations,
            long droppedIterations,
            long checksPassed,
            long checksFailed,
            Double p90LatencyMs,
            Double p95LatencyMs,
            Double p99LatencyMs,
            boolean complete,
            String note,
            Long peakAllocatedVUs,
            String source
    ) {
        public MeasurementEvidence toEvidence(
                UUID runId, UUID attemptId, UUID shardId, UUID snapshotId,
                int plannedMeasurementSeconds, Double requestedLoadRate, String requestedLoadUnit,
                Instant collectedAt) {
            double windowSeconds = plannedMeasurementSeconds > 0 ? (double) plannedMeasurementSeconds
                    : (windowStartAt != null && windowEndAt != null
                        ? Math.max(0.0, Duration.between(windowStartAt, windowEndAt).toMillis() / 1000.0) : 0.0);
            Double achievedRate = (windowSeconds > 0.0 && iterations >= 0L)
                    ? iterations / windowSeconds : null;
            // Completed-pod stdout logs are direct terminated-container records (no scrape lag).
            // Delayed collection after pod exit must not mark a complete window as stale.
            long freshness = (complete && windowStartAt != null && windowEndAt != null)
                    ? 0L
                    : (windowEndAt != null && collectedAt != null
                        ? Math.max(0L, Duration.between(windowEndAt, collectedAt).getSeconds()) : 0L);
            return new MeasurementEvidence(
                    runId, attemptId, shardId, snapshotId,
                    source, SCOPE,
                    windowStartAt, windowEndAt, collectedAt,
                    complete && windowStartAt != null && windowEndAt != null,
                    windowSeconds > 0.0 ? windowSeconds : null,
                    coverageRatio,
                    freshness,
                    requestedLoadRate,
                    requestedLoadUnit,
                    achievedRate,
                    totalRequests,
                    failedRequests,
                    iterations,
                    droppedIterations,
                    false,
                    null,
                    null,
                    p90LatencyMs,
                    p95LatencyMs,
                    p99LatencyMs,
                    null,
                    null,
                    null,
                    false,
                    false,
                    complete ? checksPassed : null,
                    complete ? checksFailed : null,
                    note
            );
        }
    }

    private record HttpSample(Instant time, int status, int errorCode, String metric, double value) {}
    private record DroppedPoint(Instant time, long count) {}
    private record Key(Instant time, int status, int errorCode) {}
    private static final class PairCounts { int reqs; int durs; }

    private final ObjectMapper json;

    public K6MeasurementWindow(ObjectMapper json) {
        this.json = json.copy()
                .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
                .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
    }

    public ParsedWindow parse(String logText, Instant podStartedAt, Instant podFinishedAt,
                              int warmupSeconds, int measurementSeconds) {
        if (warmupSeconds < 0 || measurementSeconds <= 0) {
            throw new IllegalArgumentException("Invalid warm-up or measurement window configuration.");
        }
        if (logText == null || logText.isBlank()) {
            return incomplete(podStartedAt, podFinishedAt, warmupSeconds, measurementSeconds, 0.0,
                    "Completed worker log is empty; post-warm-up measurement evidence is unavailable.");
        }
        if (logText.getBytes(StandardCharsets.UTF_8).length >= MAX_LOG_BYTES) {
            return incomplete(podStartedAt, podFinishedAt, warmupSeconds, measurementSeconds, 0.0,
                    "Completed worker log exceeded the 4 MiB collection bound; post-warm-up evidence is truncated.");
        }
        if (!logText.endsWith("\n")) {
            return incomplete(podStartedAt, podFinishedAt, warmupSeconds, measurementSeconds, 0.0,
                    "Completed worker log ended in an incomplete line.");
        }

        List<HttpSample> httpSamples = new ArrayList<>();
        List<Instant> iterationTimes = new ArrayList<>();
        List<DroppedPoint> droppedPoints = new ArrayList<>();
        List<Map.Entry<Instant, Boolean>> checkPoints = new ArrayList<>();
        List<Map.Entry<Instant, Long>> allocatedVUs = new ArrayList<>();
        Instant earliestTrialPoint = null;
        Instant latestTrialPoint = null;

        try {
            int pos = 0;
            int len = logText.length();
            while (pos < len) {
                int nl = logText.indexOf('\n', pos);
                int end = nl < 0 ? len : nl;
                if (end - pos > MAX_LINE_CHARS) {
                    return incomplete(podStartedAt, podFinishedAt, warmupSeconds, measurementSeconds, 0.0,
                            "Completed worker log line exceeded the maximum line length bound.");
                }
                String line = logText.substring(pos, end);
                pos = nl < 0 ? len : nl + 1;
                if (line.isEmpty()) continue;
                String payload = stripTimestamp(line);
                if (!payload.startsWith("{")) continue;
                JsonNode point = json.readTree(payload);
                if (!"Point".equals(point.path("type").asText())) continue;
                String metric = point.path("metric").asText();
                JsonNode data = point.path("data");
                JsonNode tags = data.path("tags");
                // k6 reports VU gauges for the whole test, without a scenario tag. "vus" is a momentary count that can miss
                // the peak; "vus_max" is the number of VUs k6 has created, which reaches the limit when none were left.
                if ("vus_max".equals(metric)) {
                    long count = data.path("value").asLong(-1L);
                    if (count >= 0) allocatedVUs.add(Map.entry(Instant.parse(data.path("time").asText()), count));
                    continue;
                }
                String scenario = tags.path("scenario").asText("");
                if (!"trial".equals(scenario)) continue;
                String timeText = data.path("time").asText("");
                if (timeText.isEmpty()) continue;
                Instant time = Instant.parse(timeText);
                if (earliestTrialPoint == null || time.isBefore(earliestTrialPoint)) earliestTrialPoint = time;
                if (latestTrialPoint == null || time.isAfter(latestTrialPoint)) latestTrialPoint = time;

                if ("http_reqs".equals(metric) || "http_req_duration".equals(metric)) {
                    String statusText = tags.path("status").asText();
                    String rawErr = tags.path("error_code").asText("");
                    String errText = rawErr.isEmpty() ? "0" : rawErr;
                    if (!statusText.matches("0|[1-5][0-9]{2}") || !errText.matches("[0-9]{1,5}") || !data.path("value").isNumber()) {
                        return incomplete(podStartedAt, podFinishedAt, warmupSeconds, measurementSeconds, 0.0,
                                "HTTP sample fields in completed worker log could not be verified.");
                    }
                    double val = data.path("value").asDouble();
                    if (!Double.isFinite(val) || val < 0.0) {
                        return incomplete(podStartedAt, podFinishedAt, warmupSeconds, measurementSeconds, 0.0,
                                "Invalid negative or non-finite HTTP metric sample.");
                    }
                    httpSamples.add(new HttpSample(time, Integer.parseInt(statusText), Integer.parseInt(errText), metric, val));
                    if (httpSamples.size() > MAX_SAMPLES) {
                        return incomplete(podStartedAt, podFinishedAt, warmupSeconds, measurementSeconds, 0.0,
                                "Completed worker log exceeded maximum sample bound.");
                    }
                } else if ("iterations".equals(metric)) {
                    iterationTimes.add(time);
                } else if ("dropped_iterations".equals(metric)) {
                    long count = data.path("value").asLong(1L);
                    if (count > 0) droppedPoints.add(new DroppedPoint(time, count));
                } else if ("checks".equals(metric)) {
                    double val = data.path("value").asDouble(-1.0);
                    if (val == 1.0 || val == 0.0) checkPoints.add(Map.entry(time, val == 1.0));
                }
            }
        } catch (Exception invalid) {
            return incomplete(podStartedAt, podFinishedAt, warmupSeconds, measurementSeconds, 0.0,
                    "Completed worker JSON log could not be parsed cleanly.");
        }

        if (earliestTrialPoint == null) {
            return incomplete(podStartedAt, podFinishedAt, warmupSeconds, measurementSeconds, 0.0,
                    "No trial scenario metric points were found in the completed worker log.");
        }

        // Anchor the reviewed measurement window strictly to the actual trial scenario start clock.
        Instant scenarioStart = earliestTrialPoint;
        Instant windowStart = scenarioStart.plusSeconds(warmupSeconds);
        Instant windowEnd = windowStart.plusSeconds(measurementSeconds);

        // Compute coverage against the effective observed trial end (allow up to 1s k6 tick slack).
        Instant observedEnd = latestTrialPoint;
        if (podFinishedAt != null && podFinishedAt.isAfter(observedEnd)) {
            observedEnd = podFinishedAt;
        }
        double coveredMs = 0.0;
        if (observedEnd.isAfter(windowStart)) {
            Instant effectiveEnd = observedEnd.isBefore(windowEnd) ? observedEnd : windowEnd;
            coveredMs = Duration.between(windowStart, effectiveEnd).toMillis();
        }
        double plannedMs = measurementSeconds * 1000.0;
        double coverageRatio = Math.max(0.0, Math.min(1.0, coveredMs / plannedMs));

        // Filter and reconcile strictly within [windowStart, windowEnd)
        Map<Key, PairCounts> groups = new HashMap<>();
        List<Double> durations = new ArrayList<>();
        for (HttpSample s : httpSamples) {
            if (s.time().isBefore(windowStart) || !s.time().isBefore(windowEnd)) continue;
            Key key = new Key(s.time(), s.status(), s.errorCode());
            PairCounts counts = groups.computeIfAbsent(key, k -> new PairCounts());
            if (groups.size() > MAX_SAMPLES) {
                return incomplete(windowStart, windowEnd, warmupSeconds, measurementSeconds, coverageRatio,
                        "Measurement window distinct timestamp groups exceeded maximum sample bound.");
            }
            if ("http_reqs".equals(s.metric())) {
                if (s.value() != 1.0) {
                    return incomplete(windowStart, windowEnd, warmupSeconds, measurementSeconds, coverageRatio,
                            "Non-unit http_reqs point encountered in measurement window.");
                }
                counts.reqs++;
            } else {
                counts.durs++;
                durations.add(s.value());
            }
        }

        long totalRequests = 0L;
        long failedRequests = 0L;
        for (var entry : groups.entrySet()) {
            PairCounts pc = entry.getValue();
            if (pc.reqs != pc.durs) {
                return incomplete(windowStart, windowEnd, warmupSeconds, measurementSeconds, coverageRatio,
                        "HTTP request and duration samples did not reconcile within the measurement window.");
            }
            totalRequests += pc.reqs;
            Key k = entry.getKey();
            if (k.status() < 200 || k.status() > 399 || k.errorCode() != 0) {
                failedRequests += pc.reqs;
            }
        }

        long iterations = iterationTimes.stream().filter(t -> !t.isBefore(windowStart) && t.isBefore(windowEnd)).count();
        long dropped = droppedPoints.stream().filter(d -> !d.time().isBefore(windowStart) && d.time().isBefore(windowEnd))
                .mapToLong(DroppedPoint::count).sum();
        long checksPassed = checkPoints.stream().filter(e -> !e.getKey().isBefore(windowStart) && e.getKey().isBefore(windowEnd) && e.getValue()).count();
        long checksFailed = checkPoints.stream().filter(e -> !e.getKey().isBefore(windowStart) && e.getKey().isBefore(windowEnd) && !e.getValue()).count();

        Double p90 = null, p95 = null, p99 = null;
        if (!durations.isEmpty()) {
            durations.sort(Double::compare);
            p90 = percentileR7(durations, 0.90);
            p95 = percentileR7(durations, 0.95);
            p99 = percentileR7(durations, 0.99);
        }

        return new ParsedWindow(
                scenarioStart, windowStart, windowEnd, coverageRatio,
                totalRequests, failedRequests, iterations, dropped,
                checksPassed, checksFailed, p90, p95, p99,
                true,
                "Reconciled " + totalRequests + " HTTP requests in post-warm-up window (" + measurementSeconds + " s).",
                allocatedVUs.stream().filter(v -> !v.getKey().isBefore(windowStart) && v.getKey().isBefore(windowEnd))
                        .map(Map.Entry::getValue).max(Long::compare).orElse(null),
                SOURCE
        );
    }

    private static String stripTimestamp(String line) {
        if (line.startsWith("{")) return line;
        int sp = line.indexOf(' ');
        return sp > 0 && sp + 1 < line.length() ? line.substring(sp + 1) : line;
    }

    private static double percentileR7(List<Double> sorted, double p) {
        double idx = p * (sorted.size() - 1);
        int lo = (int) Math.floor(idx);
        int hi = (int) Math.ceil(idx);
        return sorted.get(lo) + (sorted.get(hi) - sorted.get(lo)) * (idx - lo);
    }

    private static ParsedWindow incomplete(Instant start, Instant end, int warmup, int measurement, double coverage, String note) {
        Instant winStart = start == null ? null : start.plusSeconds(warmup);
        Instant winEnd = winStart == null ? end : winStart.plusSeconds(measurement);
        return new ParsedWindow(start, winStart, winEnd, coverage, 0L, 0L, 0L, 0L, 0L, 0L, null, null, null, false, note, null, SOURCE);
    }
}
