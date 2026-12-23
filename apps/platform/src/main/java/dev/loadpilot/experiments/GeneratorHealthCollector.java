package dev.loadpilot.experiments;

import dev.loadpilot.integrations.k6.*;
import dev.loadpilot.measurements.GeneratorHealth;
import java.time.*;
import java.util.*;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.*;

/**
 * Samples the k6 worker Pod's CPU and memory while a run is active and summarizes them over the measurement window.
 * A failed read never changes the run: missing readings only make generator health UNKNOWN.
 */
@Service
public class GeneratorHealthCollector {
    private static final Logger log = LoggerFactory.getLogger(GeneratorHealthCollector.class);
    private static final double BYTES_PER_MIB = 1048576.0;
    static final int MINIMUM_READINGS = 2;
    static final Duration SAMPLE_INTERVAL = Duration.ofSeconds(5);

    public enum State { READY, MISSING, STALE, INVALID, FORBIDDEN, UNAVAILABLE }

    public record Sample(Instant sampledAt, Instant metricAt, String podUid, Double cpuMillicores, Double memoryMiB, State state) {}

    private final JdbcTemplate db;
    private final ExecutionPlans plans;
    private final ExecutionClusterClients clients;

    public GeneratorHealthCollector(JdbcTemplate db, ExecutionPlans plans, ExecutionClusterClients clients) {
        this.db = db;
        this.plans = plans;
        this.clients = clients;
    }

    @Transactional(propagation = Propagation.NEVER)
    public void sampleIfNeeded(RunIntents.Run run) {
        if (run == null || run.status() != RunLifecycle.Status.RUNNING || run.workerUid() == null) return;
        try {
            if (sampledRecently(run)) return;
            Sample sample;
            try {
                sample = read(run);
            } catch (ExecutionClusterClients.Problem | KubernetesWorkerCollector.Problem failure) {
                int status = failure instanceof ExecutionClusterClients.Problem scope
                        ? scope.status() : ((KubernetesWorkerCollector.Problem) failure).status();
                if (status == 409) return; // The worker is starting or has just ended; there is nothing to measure.
                sample = new Sample(Instant.now(), null, null, null, null, status == 403 ? State.FORBIDDEN : State.UNAVAILABLE);
            }
            record(run, sample);
        } catch (RuntimeException unavailable) {
            log.debug("generator_sample_skipped run_id={} exception={}", run.id(), unavailable.getClass().getSimpleName());
        }
    }

    private Sample read(RunIntents.Run run) {
        var binding = plans.clusterBinding(run.id());
        var job = plans.workerJob(run);
        var submit = run.operations().stream().filter(op -> op.kind().equals("SUBMIT") && op.status().equals("CONFIRMED")).findFirst().orElseThrow();
        var ticket = new RunDispatch.Ticket(run.id(), run.snapshotId(), run.revision(), run.attemptId(), run.shardId(), submit.id(),
                run.workerName(), run.maximumSeconds(), run.deadlineAt());
        KubernetesWorkerLogs.PodIdentity pod;
        try (var session = clients.openBound(scope(run, binding, ExecutionClusterClients.Access.READ), binding);
             var collector = new KubernetesWorkerCollector(session.client())) {
            pod = collector.metricsPod(ticket, job, run.workerUid());
        }
        Instant now = Instant.now();
        try (var session = clients.openWorkerLogs(scope(run, binding, ExecutionClusterClients.Access.METRICS), binding, pod);
             var usage = new KubernetesWorkerUsage(session.client())) {
            var read = usage.read(pod, now);
            State state = State.valueOf(read.state());
            // A reading from before this container started belongs to nothing we measured.
            if (state == State.READY && read.timestamp().isBefore(pod.startedAt())) state = State.STALE;
            if (state != State.READY) return new Sample(now, read.timestamp(), pod.uid(), null, null, state);
            return new Sample(now, read.timestamp(), pod.uid(), read.cpuMillicores().doubleValue(),
                    read.memoryBytes().doubleValue() / BYTES_PER_MIB, state);
        }
    }

    private static ExecutionClusterClients.Scope scope(RunIntents.Run run, ExecutionClusterClients.Binding binding, ExecutionClusterClients.Access access) {
        return new ExecutionClusterClients.Scope(run.targetId(), binding.connectionRevision(), binding.namespace(), run.workerName(), run.workerUid(), access);
    }

    private boolean sampledRecently(RunIntents.Run run) {
        return Boolean.TRUE.equals(db.queryForObject(
                "SELECT EXISTS (SELECT 1 FROM experiment_generator_sample WHERE run_id=? AND attempt_id=? AND sampled_at>?)",
                Boolean.class, run.id(), run.attemptId(), utc(Instant.now().minus(SAMPLE_INTERVAL))));
    }

    public void record(RunIntents.Run run, Sample sample) {
        db.update("""
                INSERT INTO experiment_generator_sample
                    (id, run_id, attempt_id, sampled_at, metric_at, pod_uid, cpu_millicores, memory_mib, state)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """, UUID.randomUUID(), run.id(), run.attemptId(), utc(sample.sampledAt()), utc(sample.metricAt()),
                sample.podUid(), sample.cpuMillicores(), sample.memoryMiB(), sample.state().name());
    }

    public GeneratorHealth summarize(UUID runId, UUID attemptId, Instant windowStart, Instant windowEnd, ExecutionBounds bounds) {
        var samples = db.query("SELECT * FROM experiment_generator_sample WHERE run_id=? AND attempt_id=? ORDER BY sampled_at",
                (row, i) -> new Sample(instant(row.getObject("sampled_at", OffsetDateTime.class)), instant(row.getObject("metric_at", OffsetDateTime.class)),
                        row.getString("pod_uid"), row.getObject("cpu_millicores", Double.class), row.getObject("memory_mib", Double.class),
                        State.valueOf(row.getString("state"))), runId, attemptId);
        return evaluate(samples, windowStart, windowEnd, bounds);
    }

    /** Pure rule. Polling can return the same reading twice, so only distinct metric timestamps inside the window count. */
    public static GeneratorHealth evaluate(List<Sample> samples, Instant windowStart, Instant windowEnd, ExecutionBounds bounds) {
        if (bounds == null || bounds.generatorCpuMillicores() == null || bounds.generatorMemoryMiB() == null)
            return GeneratorHealth.unknown("Generator limits are not recorded for this run.");
        double cpuLimit = bounds.generatorCpuMillicores(), memoryLimit = bounds.generatorMemoryMiB();
        if (windowStart == null || windowEnd == null || !windowStart.isBefore(windowEnd))
            return unknown(cpuLimit, memoryLimit, 0, "Generator usage could not be matched to a measurement window.");
        var readings = new TreeMap<Instant, Sample>();
        boolean forbidden = false;
        for (var sample : samples == null ? List.<Sample>of() : samples) {
            if (sample.state() == State.READY && usable(sample) && within(sample.metricAt(), windowStart, windowEnd))
                readings.putIfAbsent(sample.metricAt(), sample);
            else if (sample.state() == State.FORBIDDEN && within(sample.sampledAt(), windowStart, windowEnd)) forbidden = true;
        }
        if (readings.values().stream().map(Sample::podUid).distinct().count() > 1)
            return unknown(cpuLimit, memoryLimit, readings.size(), "The generator Pod changed during the measurement window.");
        if (readings.size() < MINIMUM_READINGS)
            return unknown(cpuLimit, memoryLimit, readings.size(), forbidden
                    ? "The worker account cannot read Pod metrics. Re-apply the worker access file to add this read-only permission."
                    : "Only " + readings.size() + " generator usage reading" + (readings.size() == 1 ? " was" : "s were")
                            + " available in the measurement window; at least " + MINIMUM_READINGS + " are required.");
        double window = Duration.between(windowStart, windowEnd).toMillis(), span = Duration.between(readings.firstKey(), readings.lastKey()).toMillis();
        if (window >= 10_000 && span < window * 0.4)
            return unknown(cpuLimit, memoryLimit, readings.size(), "Generator usage readings covered less than 40% of the measurement window.");
        double cpu = readings.values().stream().mapToDouble(Sample::cpuMillicores).max().orElseThrow();
        double memory = readings.values().stream().mapToDouble(Sample::memoryMiB).max().orElseThrow();
        var state = GeneratorHealth.classify(cpu / cpuLimit, memory / memoryLimit);
        return new GeneratorHealth(state, cpu, cpuLimit, memory, memoryLimit, readings.size(), null, null, null,
                String.format(Locale.ROOT, "Peak CPU %.0f%% and memory %.0f%% of the generator limits.", 100 * cpu / cpuLimit, 100 * memory / memoryLimit));
    }

    private static GeneratorHealth unknown(double cpuLimit, double memoryLimit, int readings, String reason) {
        return new GeneratorHealth(GeneratorHealth.State.UNKNOWN, null, cpuLimit, null, memoryLimit, readings, null, null, null, reason);
    }
    private static boolean usable(Sample sample) {
        return sample.metricAt() != null && sample.podUid() != null && finite(sample.cpuMillicores()) && finite(sample.memoryMiB());
    }
    private static boolean finite(Double value) { return value != null && Double.isFinite(value) && value >= 0; }
    private static boolean within(Instant at, Instant from, Instant until) { return at != null && !at.isBefore(from) && !at.isAfter(until); }
    private static OffsetDateTime utc(Instant at) { return at == null ? null : at.atOffset(ZoneOffset.UTC); }
    private static Instant instant(OffsetDateTime at) { return at == null ? null : at.toInstant(); }
}
