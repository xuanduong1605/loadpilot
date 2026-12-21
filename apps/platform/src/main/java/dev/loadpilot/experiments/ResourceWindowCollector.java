package dev.loadpilot.experiments;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.integrations.ConnectionProblem;
import dev.loadpilot.integrations.Inspection;
import dev.loadpilot.integrations.InspectionTokenRenewer;
import dev.loadpilot.integrations.SystemInspector;
import java.math.BigDecimal;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.*;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

/**
 * Collects timestamped target-cluster PodMetrics samples during active runs and computes
 * deterministic MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW aggregates strictly over [windowStart, windowEnd].
 * Never substitutes a single point-in-time check for a measurement-window maximum and never zero-fills missing data.
 */
@Service
public class ResourceWindowCollector {
    private static final Logger log = LoggerFactory.getLogger(ResourceWindowCollector.class);
    private static final double BYTES_PER_MIB = 1048576.0;
    static final int MINIMUM_WINDOW_SAMPLES = 2;

    public record Sample(
            UUID id,
            UUID runId,
            UUID attemptId,
            Instant sampledAt,
            Instant oldestMetricAt,
            String deploymentUid,
            int podCount,
            List<String> podNames,
            Double cpuMillicoresSum,
            Double memoryMibSum,
            String source,
            ResourceDiagnostics.State state,
            String reason
    ) {}

    public record WindowSummary(
            boolean valid,
            Double maxCpuMillicores,
            Double maxMemoryMib,
            int validSampleCount,
            int totalSampleCount,
            String deploymentUid,
            boolean podChurnDetected,
            String source,
            String diagnostic
    ) {}

    private final JdbcTemplate db;
    private final SystemInspector inspector;
    private final ExperimentSnapshots.Store snapshots;
    private final ObjectMapper json;
    private final InspectionTokenRenewer inspectionRenewer;

    public ResourceWindowCollector(JdbcTemplate db, SystemInspector inspector,
                                   ExperimentSnapshots.Store snapshots, ObjectMapper json) {
        this(db, inspector, snapshots, json, null);
    }

    @Autowired
    public ResourceWindowCollector(JdbcTemplate db, SystemInspector inspector,
                                   ExperimentSnapshots.Store snapshots, ObjectMapper json,
                                   @Autowired(required = false) InspectionTokenRenewer inspectionRenewer) {
        this.db = db;
        this.inspector = inspector;
        this.snapshots = snapshots;
        this.json = json;
        this.inspectionRenewer = inspectionRenewer;
    }

    /** Captures one timestamped PodMetrics sample for a running run if its snapshot requires resource SLOs. */
    public void sampleIfNeeded(RunIntents.Run run) {
        if (run == null || run.status() != RunLifecycle.Status.RUNNING) return;
        ExperimentSnapshots.Snapshot snap;
        try {
            snap = snapshots.get(run.snapshotId());
        } catch (RuntimeException missing) {
            return;
        }
        var slo = snap.inputs().sloPolicy();
        if (slo == null || slo.resourceConditions() == null || slo.resourceConditions().isEmpty()) {
            return;
        }
        var target = snap.inputs().target();
        Instant now = Instant.now();
        try {
            Inspection data = inspector.resources(target.id());
            var check = ResourceDiagnostics.classify(target, data, now);
            // If a background inspection renewal is actively rotating credentials right at this instant
            // and the poll observed a transient 401, retry once cleanly; if still mid-rotation, record
            // UNAVAILABLE rather than hard FORBIDDEN so a single rotation boundary does not abort an
            // otherwise valid measurement window (persistent failures still yield INSUFFICIENT_DATA).
            if (check.state() == ResourceDiagnostics.State.FORBIDDEN
                    && isTransientRotationAuth(data, target)) {
                data = inspector.resources(target.id());
                check = ResourceDiagnostics.classify(target, data, Instant.now());
                if (check.state() == ResourceDiagnostics.State.FORBIDDEN
                        && isTransientRotationAuth(data, target)) {
                    check = new ResourceDiagnostics.Check(
                            ResourceDiagnostics.State.UNAVAILABLE, Instant.now(), null,
                            check.source(), target.namespace(), target.deployment(), target.container(),
                            "Inspection credential renewal in progress; next sample will use the rotated credential.");
                }
            }
            String uid = data != null && data.workload() != null ? data.workload().uid() : null;
            List<String> podNames = data == null || data.pods() == null
                    ? List.of()
                    : data.pods().stream().map(Inspection.Pod::name).filter(Objects::nonNull).sorted().toList();
            Double cpuSum = null;
            Double memMibSum = null;
            if (check.state() == ResourceDiagnostics.State.FRESH && data != null && data.pods() != null && !data.pods().isEmpty()) {
                BigDecimal cpuTotal = BigDecimal.ZERO;
                BigDecimal memBytesTotal = BigDecimal.ZERO;
                boolean allValid = true;
                for (var pod : data.pods()) {
                    var usage = pod.usage();
                    if (usage == null || usage.cpuMillicores() == null || usage.memoryBytes() == null
                            || usage.cpuMillicores().signum() < 0 || usage.memoryBytes().signum() < 0) {
                        allValid = false;
                        break;
                    }
                    cpuTotal = cpuTotal.add(usage.cpuMillicores());
                    memBytesTotal = memBytesTotal.add(usage.memoryBytes());
                }
                if (allValid) {
                    cpuSum = cpuTotal.doubleValue();
                    memMibSum = memBytesTotal.doubleValue() / BYTES_PER_MIB;
                }
            }
            recordSample(new Sample(
                    UUID.randomUUID(), run.id(), run.attemptId(), now, check.sampleAt(),
                    uid, podNames.size(), podNames, cpuSum, memMibSum,
                    check.source(), check.state(), check.reason()
            ));
        } catch (ConnectionProblem failure) {
            var state = failure.status() == 401 || failure.status() == 403
                    ? ResourceDiagnostics.State.FORBIDDEN : ResourceDiagnostics.State.UNAVAILABLE;
            recordSample(new Sample(
                    UUID.randomUUID(), run.id(), run.attemptId(), now, null,
                    null, 0, List.of(), null, null,
                    "Kubernetes Metrics API (PodMetrics)", state, failure.getMessage()
            ));
        } catch (RuntimeException unavailable) {
            log.debug("resource_window_sample_skipped run_id={} exception={}", run.id(), unavailable.getClass().getSimpleName());
        }
    }

    public void recordSample(Sample sample) {
        db.update("""
                INSERT INTO experiment_resource_sample
                    (id, run_id, attempt_id, sampled_at, oldest_metric_at, deployment_uid,
                     pod_count, pod_names_json, cpu_millicores_sum, memory_mib_sum, source, state, reason)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                sample.id(),
                sample.runId(),
                sample.attemptId(),
                OffsetDateTime.ofInstant(sample.sampledAt(), ZoneOffset.UTC),
                sample.oldestMetricAt() == null ? null : OffsetDateTime.ofInstant(sample.oldestMetricAt(), ZoneOffset.UTC),
                sample.deploymentUid(),
                sample.podCount(),
                encodePodNames(sample.podNames()),
                sample.cpuMillicoresSum(),
                sample.memoryMibSum(),
                sample.source() == null ? "Kubernetes Metrics API (PodMetrics)" : sample.source(),
                sample.state().name(),
                sample.reason());
    }

    public List<Sample> loadSamples(UUID runId, UUID attemptId) {
        return db.query("""
                SELECT * FROM experiment_resource_sample
                WHERE run_id = ? AND attempt_id = ?
                ORDER BY sampled_at ASC
                """, (row, i) -> new Sample(
                row.getObject("id", UUID.class),
                row.getObject("run_id", UUID.class),
                row.getObject("attempt_id", UUID.class),
                row.getObject("sampled_at", OffsetDateTime.class).toInstant(),
                row.getObject("oldest_metric_at", OffsetDateTime.class) == null
                        ? null : row.getObject("oldest_metric_at", OffsetDateTime.class).toInstant(),
                row.getString("deployment_uid"),
                row.getInt("pod_count"),
                decodePodNames(row.getString("pod_names_json")),
                row.getObject("cpu_millicores_sum") == null ? null : row.getDouble("cpu_millicores_sum"),
                row.getObject("memory_mib_sum") == null ? null : row.getDouble("memory_mib_sum"),
                row.getString("source"),
                ResourceDiagnostics.State.valueOf(row.getString("state")),
                row.getString("reason")
        ), runId, attemptId);
    }

    public WindowSummary aggregateWindow(UUID runId, UUID attemptId, ExperimentSnapshots.TargetInput target,
                                         Instant windowStart, Instant windowEnd) {
        return evaluateSamples(loadSamples(runId, attemptId), windowStart, windowEnd, target);
    }

    /**
     * Pure deterministic evaluator for MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW.
     * Enforces warm-up exclusion, minimum sample count (>= 2), freshness, immutable Deployment UID consistency,
     * coverage span, and non-negative values.
     */
    public static WindowSummary evaluateSamples(List<Sample> allSamples, Instant windowStart, Instant windowEnd,
                                                ExperimentSnapshots.TargetInput target) {
        String scope = target != null ? target.namespace() + "/" + target.deployment() + " (" + target.container() + ")" : "target";
        if (windowStart == null || windowEnd == null || !windowStart.isBefore(windowEnd)) {
            return new WindowSummary(false, null, null, 0, 0, null, false, "Kubernetes Metrics API (PodMetrics)",
                    "PodMetrics window aggregation failed for " + scope + ": measurement window boundaries are missing or invalid.");
        }
        List<Sample> inWindow = allSamples == null ? List.of() : allSamples.stream()
                .filter(s -> s != null && s.sampledAt() != null
                        && !s.sampledAt().isBefore(windowStart) && !s.sampledAt().isAfter(windowEnd))
                .sorted(Comparator.comparing(Sample::sampledAt))
                .toList();
        if (inWindow.isEmpty()) {
            return new WindowSummary(false, null, null, 0, 0, null, false, "Kubernetes Metrics API (PodMetrics)",
                    "PodMetrics check MISSING for " + scope + ": 0 resource samples were collected during the post-warm-up measurement window.");
        }
        for (Sample s : inWindow) {
            if (s.state() == ResourceDiagnostics.State.FORBIDDEN) {
                return new WindowSummary(false, null, null, 0, inWindow.size(), null, false, s.source(),
                        "PodMetrics check FORBIDDEN for " + scope + ": Kubernetes PodMetrics access was denied during the measurement window.");
            }
            if (s.state() == ResourceDiagnostics.State.SCOPE_CHANGED) {
                return new WindowSummary(false, null, null, 0, inWindow.size(), null, false, s.source(),
                        "PodMetrics check SCOPE_CHANGED for " + scope + ": registered target metadata changed during the measurement window.");
            }
        }
        List<Sample> valid = new ArrayList<>();
        int staleCount = 0;
        for (Sample s : inWindow) {
            if (s.state() == ResourceDiagnostics.State.STALE) {
                staleCount++;
                continue;
            }
            if (s.state() != ResourceDiagnostics.State.FRESH) continue;
            if (s.deploymentUid() == null || s.deploymentUid().isBlank() || s.podCount() <= 0) continue;
            if (s.cpuMillicoresSum() == null || !Double.isFinite(s.cpuMillicoresSum()) || s.cpuMillicoresSum() < 0) continue;
            if (s.memoryMibSum() == null || !Double.isFinite(s.memoryMibSum()) || s.memoryMibSum() < 0) continue;
            if (s.oldestMetricAt() == null || s.oldestMetricAt().isBefore(s.sampledAt().minusSeconds(120))
                    || s.oldestMetricAt().isAfter(s.sampledAt().plusSeconds(5))) {
                staleCount++;
                continue;
            }
            valid.add(s);
        }
        if (valid.size() < MINIMUM_WINDOW_SAMPLES) {
            String detail = valid.size() == 1
                    ? "only 1 valid sample was captured (a single point sample cannot establish a window maximum; minimum " + MINIMUM_WINDOW_SAMPLES + " required)"
                    : "only " + valid.size() + " valid samples were captured" + (staleCount > 0 ? " (" + staleCount + " stale)" : "");
            return new WindowSummary(false, null, null, valid.size(), inWindow.size(), null, false,
                    "Kubernetes Metrics API (PodMetrics)",
                    "PodMetrics check INCOMPLETE for " + scope + ": " + detail + ".");
        }
        String deploymentUid = valid.getFirst().deploymentUid();
        for (Sample s : valid) {
            if (!deploymentUid.equals(s.deploymentUid())) {
                return new WindowSummary(false, null, null, valid.size(), inWindow.size(), deploymentUid, true,
                        "Kubernetes Metrics API (PodMetrics)",
                        "PodMetrics check SCOPE_CHANGED for " + scope + ": Deployment UID changed mid-window (" + deploymentUid + " -> " + s.deploymentUid() + ").");
            }
        }
        long windowSeconds = Math.max(1L, Duration.between(windowStart, windowEnd).toSeconds());
        long spanSeconds = Duration.between(valid.getFirst().sampledAt(), valid.getLast().sampledAt()).toSeconds();
        if (windowSeconds >= 10L && spanSeconds < Math.max(2L, Math.round(windowSeconds * 0.4))) {
            return new WindowSummary(false, null, null, valid.size(), inWindow.size(), deploymentUid, false,
                    "Kubernetes Metrics API (PodMetrics)",
                    "PodMetrics check INCOMPLETE for " + scope + ": " + valid.size() + " valid samples covered only "
                            + spanSeconds + " s of the " + windowSeconds + " s measurement window.");
        }
        double maxCpu = 0.0;
        double maxMem = 0.0;
        int minPods = Integer.MAX_VALUE;
        int maxPods = 0;
        List<String> firstPods = valid.getFirst().podNames();
        boolean podChurn = false;
        for (Sample s : valid) {
            maxCpu = Math.max(maxCpu, s.cpuMillicoresSum());
            maxMem = Math.max(maxMem, s.memoryMibSum());
            minPods = Math.min(minPods, s.podCount());
            maxPods = Math.max(maxPods, s.podCount());
            if (!Objects.equals(firstPods, s.podNames())) podChurn = true;
        }
        String provenance = "Kubernetes PodMetrics (MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW; "
                + valid.size() + " valid samples across " + spanSeconds + "s/" + windowSeconds + "s, "
                + "uid=" + deploymentUid + ", pods=" + (minPods == maxPods ? minPods : minPods + "-" + maxPods)
                + (podChurn ? ", pod-churn=observed" : "") + ")";
        return new WindowSummary(true, maxCpu, maxMem, valid.size(), inWindow.size(),
                deploymentUid, podChurn, provenance, provenance);
    }

    private boolean isTransientRotationAuth(Inspection data, ExperimentSnapshots.TargetInput target) {
        if (inspectionRenewer == null || target == null || data == null) return false;
        boolean renewing = inspectionRenewer.isRenewingTarget(target.id())
                || inspectionRenewer.isRenewingProject(target.namespace());
        if (!renewing) return false;
        boolean auth401 = (data.kubernetes() != null && ("UNAUTHORIZED".equals(data.kubernetes().state())
                || "TOKEN_EXPIRED".equals(data.kubernetes().state())
                || Integer.valueOf(401).equals(data.kubernetes().httpStatus())))
                || (data.metrics() != null && ("UNAUTHORIZED".equals(data.metrics().state())
                || "TOKEN_EXPIRED".equals(data.metrics().state())
                || Integer.valueOf(401).equals(data.metrics().httpStatus())));
        return auth401;
    }

    private String encodePodNames(List<String> names) {
        try { return json.writeValueAsString(names == null ? List.of() : names); }
        catch (Exception ignored) { return "[]"; }
    }

    private List<String> decodePodNames(String raw) {
        try {
            if (raw == null || raw.isBlank()) return List.of();
            String[] arr = json.readValue(raw, String[].class);
            return List.of(arr);
        } catch (Exception ignored) { return List.of(); }
    }
}
