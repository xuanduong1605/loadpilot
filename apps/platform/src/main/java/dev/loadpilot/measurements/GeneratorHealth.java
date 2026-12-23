package dev.loadpilot.measurements;

/**
 * Measured load generator usage over the measurement window. UNKNOWN is never treated as healthy.
 * vuLimitReached is context, not a health state: a slow target also ties up virtual users.
 */
public record GeneratorHealth(
        State state,
        Double maxCpuMillicores,
        Double cpuLimitMillicores,
        Double maxMemoryMiB,
        Double memoryLimitMiB,
        int readings,
        Long peakAllocatedVUs,
        Integer maximumVUs,
        Boolean vuLimitReached,
        String reason
) {
    public enum State { HEALTHY, NEAR_LIMIT, OVERLOADED, UNKNOWN }

    public static final double WARNING_RATIO = 0.80;
    public static final double OVERLOAD_RATIO = 0.95;
    public static final String SOURCE = "Kubernetes PodMetrics (k6 worker)";

    public static GeneratorHealth unknown(String reason) {
        return new GeneratorHealth(State.UNKNOWN, null, null, null, null, 0, null, null, null, reason);
    }

    public Double cpuRatio() { return ratio(maxCpuMillicores, cpuLimitMillicores); }

    public Double memoryRatio() { return ratio(maxMemoryMiB, memoryLimitMiB); }

    /** Adds what k6 reported. The limit counts as reached only if work was dropped while every allowed VU existed. */
    public GeneratorHealth withVirtualUsers(Long peakAllocated, Integer maximum, Long droppedIterations) {
        Boolean reached = peakAllocated == null || maximum == null || droppedIterations == null
                ? null : droppedIterations > 0 && peakAllocated >= maximum;
        return new GeneratorHealth(state, maxCpuMillicores, cpuLimitMillicores, maxMemoryMiB, memoryLimitMiB,
                readings, peakAllocated, maximum, reached, reason);
    }

    public static State classify(double cpuRatio, double memoryRatio) {
        double worst = Math.max(cpuRatio, memoryRatio);
        return worst >= OVERLOAD_RATIO ? State.OVERLOADED : worst >= WARNING_RATIO ? State.NEAR_LIMIT : State.HEALTHY;
    }

    private static Double ratio(Double used, Double limit) {
        return used == null || limit == null || limit <= 0.0 ? null : used / limit;
    }
}
