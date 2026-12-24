package dev.loadpilot.reporting;

import com.fasterxml.jackson.annotation.JsonInclude;
import dev.loadpilot.measurements.EndpointResult;
import dev.loadpilot.measurements.GeneratorHealth;
import dev.loadpilot.measurements.SloVerdict;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

/** Immutable report snapshot contract separating execution, SLO verdict, and restoration outcomes. */
public final class ReportModels {
    public static final String SCHEMA_VERSION = "loadpilot-report-v1";

    private ReportModels() {}

    public record ReportDocument(
            UUID reportId,
            String schemaVersion,
            Instant generatedAt,
            String generatedBy,
            UUID runId,
            UUID attemptId,
            UUID shardId,
            UUID snapshotId,
            String snapshotSha256,
            String targetName,
            String environment,
            String namespace,
            String deployment,
            String container,
            String scriptName,
            int scriptVersion,
            String scriptSha256,
            String mode,
            String loadUnit,
            Integer requestedLoadRate,
            Double achievedLoadRate,
            int warmupSeconds,
            int measurementSeconds,
            String executionStatus,
            String sloVerdict,
            String restorationOutcome,
            Long totalRequests,
            Long failedRequests,
            Double totalThroughputRps,
            Double successfulThroughputRps,
            Double p95LatencyMs,
            Double errorRatio,
            List<String> validityReasons,
            List<SloVerdict.ConditionResult> conditions,
            List<String> limitations,
            @JsonInclude(JsonInclude.Include.NON_NULL) String measurementScope,
            @JsonInclude(JsonInclude.Include.NON_NULL) Double p90LatencyMs,
            @JsonInclude(JsonInclude.Include.NON_NULL) Double p99LatencyMs,
            @JsonInclude(JsonInclude.Include.NON_NULL) Long iterations,
            @JsonInclude(JsonInclude.Include.NON_NULL) Long droppedIterations,
            @JsonInclude(JsonInclude.Include.NON_NULL) Long checksPassed,
            @JsonInclude(JsonInclude.Include.NON_NULL) Long checksFailed,
            @JsonInclude(JsonInclude.Include.NON_NULL) GeneratorHealth generatorHealth,
            @JsonInclude(JsonInclude.Include.NON_NULL) List<EndpointResult> endpoints
    ) {
        public ReportDocument(
                UUID reportId, String schemaVersion, Instant generatedAt, String generatedBy,
                UUID runId, UUID attemptId, UUID shardId, UUID snapshotId, String snapshotSha256,
                String targetName, String environment, String namespace, String deployment, String container,
                String scriptName, int scriptVersion, String scriptSha256, String mode, String loadUnit,
                Integer requestedLoadRate, Double achievedLoadRate, int warmupSeconds, int measurementSeconds,
                String executionStatus, String sloVerdict, String restorationOutcome,
                Long totalRequests, Long failedRequests, Double totalThroughputRps, Double successfulThroughputRps,
                Double p95LatencyMs, Double errorRatio, List<String> validityReasons,
                List<SloVerdict.ConditionResult> conditions, List<String> limitations) {
            this(reportId, schemaVersion, generatedAt, generatedBy, runId, attemptId, shardId, snapshotId,
                    snapshotSha256, targetName, environment, namespace, deployment, container, scriptName,
                    scriptVersion, scriptSha256, mode, loadUnit, requestedLoadRate, achievedLoadRate,
                    warmupSeconds, measurementSeconds, executionStatus, sloVerdict, restorationOutcome,
                    totalRequests, failedRequests, totalThroughputRps, successfulThroughputRps, p95LatencyMs,
                    errorRatio, validityReasons, conditions, limitations, null, null, null, null, null, null, null, null, null);
        }
    }

    public record CompatibilityReport(
            UUID baselineRunId,
            UUID candidateRunId,
            boolean compatible,
            List<String> matchedDimensions,
            List<String> mismatches,
            String summary
    ) {}

    public record RetentionResult(
            boolean dryRun,
            Instant cutoff,
            int eligibleRuns,
            int protectedActiveOrRecovery,
            int protectedByReports,
            int deletedRuns
    ) {}
}
