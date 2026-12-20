package dev.loadpilot.experiments;

import dev.loadpilot.integrations.ConnectionProblem;
import dev.loadpilot.integrations.Inspection;
import dev.loadpilot.integrations.SystemInspector;
import java.time.Instant;
import java.util.HashSet;
import java.util.UUID;
import org.springframework.stereotype.Service;

/** A point-in-time availability check. Never substitute a scrape for the required window maximum. */
@Service
public class ResourceDiagnostics {
    public enum State { FRESH, STALE, MISSING, INVALID, FORBIDDEN, UNAVAILABLE, SCOPE_CHANGED }
    public record Check(State state, Instant checkedAt, Instant sampleAt,
                        String source, String namespace, String deployment, String container, String reason) {
        public Check(State state, Instant checkedAt, Instant sampleAt) {
            this(state, checkedAt, sampleAt, "Kubernetes Metrics API (PodMetrics)", null, null, null, defaultReason(state));
        }
        public String description() {
            String scope = namespace != null && deployment != null && container != null
                    ? " for " + namespace + "/" + deployment + " (" + container + ")" : "";
            String via = source != null && !source.isBlank() ? " via " + source : "";
            return "PodMetrics check " + state + scope + via + " at " + checkedAt
                    + (sampleAt == null ? " (no sample timestamp)" : " (oldest sample " + sampleAt + ")")
                    + ". " + (reason != null && !reason.isBlank() ? reason + " " : "")
                    + "No resource maximum over the measurement window was captured.";
        }
    }

    private final SystemInspector inspector;
    private final ExperimentSnapshots.Store snapshots;
    public ResourceDiagnostics(SystemInspector inspector, ExperimentSnapshots.Store snapshots) {
        this.inspector = inspector;
        this.snapshots = snapshots;
    }

    public Check preflight(UUID snapshotId) {
        return inspect(snapshots.get(snapshotId).inputs().target());
    }

    public Check inspect(ExperimentSnapshots.TargetInput target) {
        try {
            return classify(target, inspector.resources(target.id()), Instant.now());
        } catch (ConnectionProblem failure) {
            State state = failure.status() == 403 || failure.status() == 401 ? State.FORBIDDEN : State.UNAVAILABLE;
            return scoped(state, Instant.now(), null, "Kubernetes Metrics API (PodMetrics)", target);
        } catch (RuntimeException unavailable) {
            // Optional diagnostics cannot prevent persistence of completed HTTP evidence.
            return scoped(State.UNAVAILABLE, Instant.now(), null, "Kubernetes Metrics API (PodMetrics)", target);
        }
    }

    private static Check scoped(State state, Instant checkedAt, Instant sampleAt, String source, ExperimentSnapshots.TargetInput target) {
        return new Check(state, checkedAt, sampleAt,
                source != null && !source.isBlank() ? source : "Kubernetes Metrics API (PodMetrics)",
                target == null ? null : target.namespace(),
                target == null ? null : target.deployment(),
                target == null ? null : target.container(),
                defaultReason(state));
    }

    private static String defaultReason(State state) {
        return switch (state) {
            case FRESH -> "Latest point-in-time sample is fresh and scoped to the target container.";
            case STALE -> "Latest resource sample is older than the 120 s freshness bound.";
            case MISSING -> "No pod or container usage samples were returned for the target scope.";
            case INVALID -> "Returned pod resource sample was malformed, negative, or missing required fields.";
            case FORBIDDEN -> "Access to Kubernetes API or PodMetrics was denied (HTTP 401/403).";
            case UNAVAILABLE -> "Kubernetes API or PodMetrics endpoint was unavailable.";
            case SCOPE_CHANGED -> "Registered target metadata changed after snapshot finalization.";
        };
    }

    private static boolean denied(Inspection.Check check) {
        return check != null && ("TOKEN_EXPIRED".equals(check.state()) || "FORBIDDEN".equals(check.state())
                || "UNAUTHORIZED".equals(check.state())
                || Integer.valueOf(403).equals(check.httpStatus()) || Integer.valueOf(401).equals(check.httpStatus()));
    }

    private static String expiredInspectionReason(Inspection data) {
        if (data.kubernetes() != null && "TOKEN_EXPIRED".equals(data.kubernetes().state())
                && data.kubernetes().message() != null && !data.kubernetes().message().isBlank()) {
            return data.kubernetes().message() + " HTTP-only runs are unaffected; windowed resource SLOs require a fresh read-only inspection token.";
        }
        if (data.metrics() != null && "TOKEN_EXPIRED".equals(data.metrics().state())
                && data.metrics().message() != null && !data.metrics().message().isBlank()) {
            return data.metrics().message() + " HTTP-only runs are unaffected; windowed resource SLOs require a fresh read-only inspection token.";
        }
        return null;
    }

    static Check classify(ExperimentSnapshots.TargetInput target, Inspection data, Instant now) {
        String source = data != null && data.metrics() != null && data.metrics().source() != null && !data.metrics().source().isBlank()
                ? data.metrics().source() : "Kubernetes Metrics API (PodMetrics)";
        if (data == null) return scoped(State.UNAVAILABLE, now, null, source, target);
        if (!target.id().equals(data.targetId()) || target.revision() != data.targetRevision())
            return scoped(State.SCOPE_CHANGED, now, null, source, target);
        if (denied(data.kubernetes()) || denied(data.metrics())) {
            String expiredReason = expiredInspectionReason(data);
            if (expiredReason != null) {
                return new Check(State.FORBIDDEN, now, null, source,
                        target == null ? null : target.namespace(),
                        target == null ? null : target.deployment(),
                        target == null ? null : target.container(),
                        expiredReason);
            }
            return scoped(State.FORBIDDEN, now, null, source, target);
        }
        if (data.kubernetes() == null || !"READY".equals(data.kubernetes().state()) || data.metrics() == null
                || !("READY".equals(data.metrics().state()) || "INCOMPLETE".equals(data.metrics().state())))
            return scoped(State.UNAVAILABLE, now, null, source, target);
        if (data.pods() == null || data.pods().isEmpty()) return scoped(State.MISSING, now, null, source, target);
        var names = new HashSet<String>();
        Instant oldest = null;
        boolean missing = false, stale = false, invalid = false;
        for (var pod : data.pods()) {
            if (pod == null || pod.name() == null || !names.add(pod.name())) { invalid = true; continue; }
            var usage = pod.usage();
            if (usage == null || "MISSING".equals(usage.state())) { missing = true; continue; }
            var time = usage.timestamp();
            if (time != null && (oldest == null || time.isBefore(oldest))) oldest = time;
            if ("STALE".equals(usage.state())) { stale = true; continue; }
            if (!"READY".equals(usage.state()) || time == null || time.isAfter(now.plusSeconds(5))
                    || usage.cpuMillicores() == null || usage.memoryBytes() == null
                    || usage.cpuMillicores().signum() < 0 || usage.memoryBytes().signum() < 0) invalid = true;
            else if (time.isBefore(now.minusSeconds(120))) stale = true;
        }
        State state = invalid ? State.INVALID : stale ? State.STALE
                : missing || !"READY".equals(data.metrics().state()) ? State.MISSING : State.FRESH;
        return scoped(state, now, oldest, source, target);
    }
}
