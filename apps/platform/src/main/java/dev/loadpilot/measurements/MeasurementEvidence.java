package dev.loadpilot.measurements;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

/**
 * Immutable scoped measurement evidence with provenance, load delivery, and optional target resources.
 * Never zero-fills missing values and never averages shard percentiles.
 */
public record MeasurementEvidence(
        UUID runId,
        UUID attemptId,
        UUID shardId,
        UUID snapshotId,
        String source,
        String scope,
        Instant windowStartAt,
        Instant windowEndAt,
        Instant collectedAt,
        boolean warmupExcluded,
        Double windowDurationSeconds,
        Double coverageRatio,
        Long freshnessSeconds,
        Double requestedLoadRate,
        String requestedLoadUnit,
        Double achievedLoadRate,
        Long totalRequests,
        Long failedRequests,
        Long iterations,
        Long droppedIterations,
        boolean generatorSaturated,
        Double generatorCpuUtilizationRatio,
        Double generatorMemoryUtilizationRatio,
        Double p90LatencyMs,
        Double p95LatencyMs,
        Double p99LatencyMs,
        Double cpuUsageMillicores,
        Double memoryWorkingSetMiB,
        String resourceSource,
        boolean resourceAvailable,
        boolean resourceFresh,
        @JsonInclude(JsonInclude.Include.NON_NULL) Long checksPassed,
        @JsonInclude(JsonInclude.Include.NON_NULL) Long checksFailed,
        @JsonInclude(JsonInclude.Include.NON_NULL) String captureNote,
        @JsonInclude(JsonInclude.Include.NON_NULL) GeneratorHealth generatorHealth,
        @JsonInclude(JsonInclude.Include.NON_NULL) List<EndpointResult> endpoints
) {
    public MeasurementEvidence(
            UUID runId, UUID attemptId, UUID shardId, UUID snapshotId,
            String source, String scope, Instant windowStartAt, Instant windowEndAt, Instant collectedAt,
            boolean warmupExcluded, Double windowDurationSeconds, Double coverageRatio, Long freshnessSeconds,
            Double requestedLoadRate, String requestedLoadUnit, Double achievedLoadRate,
            Long totalRequests, Long failedRequests, Long iterations, Long droppedIterations,
            boolean generatorSaturated, Double generatorCpuUtilizationRatio, Double generatorMemoryUtilizationRatio,
            Double p90LatencyMs, Double p95LatencyMs, Double p99LatencyMs,
            Double cpuUsageMillicores, Double memoryWorkingSetMiB, String resourceSource,
            boolean resourceAvailable, boolean resourceFresh, Long checksPassed, Long checksFailed, String captureNote) {
        this(runId, attemptId, shardId, snapshotId, source, scope, windowStartAt, windowEndAt, collectedAt,
                warmupExcluded, windowDurationSeconds, coverageRatio, freshnessSeconds, requestedLoadRate,
                requestedLoadUnit, achievedLoadRate, totalRequests, failedRequests, iterations, droppedIterations,
                generatorSaturated, generatorCpuUtilizationRatio, generatorMemoryUtilizationRatio,
                p90LatencyMs, p95LatencyMs, p99LatencyMs, cpuUsageMillicores, memoryWorkingSetMiB,
                resourceSource, resourceAvailable, resourceFresh, checksPassed, checksFailed, captureNote, null, null);
    }
    public MeasurementEvidence(
            UUID runId, UUID attemptId, UUID shardId, UUID snapshotId,
            String source, String scope, Instant windowStartAt, Instant windowEndAt, Instant collectedAt,
            boolean warmupExcluded, Double windowDurationSeconds, Double coverageRatio, Long freshnessSeconds,
            Double requestedLoadRate, String requestedLoadUnit, Double achievedLoadRate,
            Long totalRequests, Long failedRequests, Long iterations, Long droppedIterations,
            boolean generatorSaturated, Double generatorCpuUtilizationRatio, Double generatorMemoryUtilizationRatio,
            Double p90LatencyMs, Double p95LatencyMs, Double p99LatencyMs,
            Double cpuUsageMillicores, Double memoryWorkingSetMiB, String resourceSource,
            boolean resourceAvailable, boolean resourceFresh) {
        this(runId, attemptId, shardId, snapshotId, source, scope, windowStartAt, windowEndAt, collectedAt,
                warmupExcluded, windowDurationSeconds, coverageRatio, freshnessSeconds, requestedLoadRate,
                requestedLoadUnit, achievedLoadRate, totalRequests, failedRequests, iterations, droppedIterations,
                generatorSaturated, generatorCpuUtilizationRatio, generatorMemoryUtilizationRatio,
                p90LatencyMs, p95LatencyMs, p99LatencyMs, cpuUsageMillicores, memoryWorkingSetMiB,
                resourceSource, resourceAvailable, resourceFresh, null, null, null);
    }
    public MeasurementEvidence withResourceDiagnostic(String diagnostic) {
        return new MeasurementEvidence(runId, attemptId, shardId, snapshotId, source, scope, windowStartAt,
                windowEndAt, collectedAt, warmupExcluded, windowDurationSeconds, coverageRatio, freshnessSeconds,
                requestedLoadRate, requestedLoadUnit, achievedLoadRate, totalRequests, failedRequests, iterations,
                droppedIterations, generatorSaturated, generatorCpuUtilizationRatio, generatorMemoryUtilizationRatio,
                p90LatencyMs, p95LatencyMs, p99LatencyMs, cpuUsageMillicores, memoryWorkingSetMiB, diagnostic,
                resourceAvailable, resourceFresh, checksPassed, checksFailed, captureNote, generatorHealth, endpoints);
    }

    /** Records measured generator usage. Only a measured overload marks the generator as saturated. */
    public MeasurementEvidence withGeneratorHealth(GeneratorHealth health) {
        return new MeasurementEvidence(runId, attemptId, shardId, snapshotId, source, scope, windowStartAt,
                windowEndAt, collectedAt, warmupExcluded, windowDurationSeconds, coverageRatio, freshnessSeconds,
                requestedLoadRate, requestedLoadUnit, achievedLoadRate, totalRequests, failedRequests, iterations,
                droppedIterations, generatorSaturated || health.state() == GeneratorHealth.State.OVERLOADED,
                health.cpuRatio(), health.memoryRatio(),
                p90LatencyMs, p95LatencyMs, p99LatencyMs, cpuUsageMillicores, memoryWorkingSetMiB, resourceSource,
                resourceAvailable, resourceFresh, checksPassed, checksFailed, captureNote, health, endpoints);
    }

    /** The rows add up to the run's requests. */
    public MeasurementEvidence withEndpoints(List<EndpointResult> results) {
        return new MeasurementEvidence(runId, attemptId, shardId, snapshotId, source, scope, windowStartAt,
                windowEndAt, collectedAt, warmupExcluded, windowDurationSeconds, coverageRatio, freshnessSeconds,
                requestedLoadRate, requestedLoadUnit, achievedLoadRate, totalRequests, failedRequests, iterations,
                droppedIterations, generatorSaturated, generatorCpuUtilizationRatio, generatorMemoryUtilizationRatio,
                p90LatencyMs, p95LatencyMs, p99LatencyMs, cpuUsageMillicores, memoryWorkingSetMiB, resourceSource,
                resourceAvailable, resourceFresh, checksPassed, checksFailed, captureNote, generatorHealth,
                results == null || results.isEmpty() ? null : List.copyOf(results));
    }

    public MeasurementEvidence withResourceWindow(Double maxCpuMillicores, Double maxMemoryWorkingSetMiB,
                                                  String provenance, boolean available, boolean fresh) {
        return new MeasurementEvidence(runId, attemptId, shardId, snapshotId, source, scope, windowStartAt,
                windowEndAt, collectedAt, warmupExcluded, windowDurationSeconds, coverageRatio, freshnessSeconds,
                requestedLoadRate, requestedLoadUnit, achievedLoadRate, totalRequests, failedRequests, iterations,
                droppedIterations, generatorSaturated, generatorCpuUtilizationRatio, generatorMemoryUtilizationRatio,
                p90LatencyMs, p95LatencyMs, p99LatencyMs, maxCpuMillicores, maxMemoryWorkingSetMiB, provenance,
                available, fresh, checksPassed, checksFailed, captureNote, generatorHealth, endpoints);
    }

    /** Total throughput N / T for T > 0, counting successful and failed requests including transport errors. */
    public Double totalThroughputRps() {
        if (totalRequests == null || totalRequests < 0 || windowDurationSeconds == null
                || !Double.isFinite(windowDurationSeconds) || windowDurationSeconds <= 0.0) {
            return null;
        }
        return totalRequests / windowDurationSeconds;
    }

    /** Successful throughput (N - E) / T for T > 0, explicitly distinct from total throughput. */
    public Double successfulThroughputRps() {
        if (totalRequests == null || failedRequests == null || totalRequests < 0
                || failedRequests < 0 || failedRequests > totalRequests
                || windowDurationSeconds == null || !Double.isFinite(windowDurationSeconds)
                || windowDurationSeconds <= 0.0) {
            return null;
        }
        return (totalRequests - failedRequests) / windowDurationSeconds;
    }

    /** Error ratio E / N defined strictly for N > 0. Zero requests yields null (never 0.0). */
    public Double errorRatio() {
        if (totalRequests == null || totalRequests <= 0 || failedRequests == null
                || failedRequests < 0 || failedRequests > totalRequests) {
            return null;
        }
        return (double) failedRequests / totalRequests;
    }

    /** Achieved-to-requested load ratio when both are positive finite values. */
    public Double achievedToRequestedRatio() {
        if (requestedLoadRate == null || achievedLoadRate == null
                || !Double.isFinite(requestedLoadRate) || !Double.isFinite(achievedLoadRate)
                || requestedLoadRate <= 0.0 || achievedLoadRate < 0.0) {
            return null;
        }
        return achievedLoadRate / requestedLoadRate;
    }
}
