package dev.loadpilot.measurements;

/**
 * Results of the requests that share one name in the script, measured over the same window as the run.
 * Percentiles come from that name's own samples. They are missing for unnamed requests and are never derived from other rows.
 */
public record EndpointResult(String name, long requests, long failed, Double p50LatencyMs, Double p95LatencyMs, Double p99LatencyMs, Double maximumLatencyMs) {
    public static final String OTHER = "Other requests";

    public Double errorRatio() { return requests == 0 ? null : (double) failed / requests; }
}
