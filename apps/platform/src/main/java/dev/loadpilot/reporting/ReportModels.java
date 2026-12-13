package dev.loadpilot.reporting;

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
            List<String> limitations
    ) {}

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
