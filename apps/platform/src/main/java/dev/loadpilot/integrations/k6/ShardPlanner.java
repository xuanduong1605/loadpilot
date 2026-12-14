package dev.loadpilot.integrations.k6;

import java.nio.charset.StandardCharsets;
import java.util.*;

/**
 * Deterministically partitions total requested load and bounded generator resources across
 * N correlated distributed k6 shards so shard rates sum exactly to total requested load.
 */
public final class ShardPlanner {
    public static final int MAX_SHARDS = 16;

    private ShardPlanner() {}

    public record ShardAssignment(
            UUID shardId,
            UUID runId,
            UUID attemptId,
            int shardIndex,
            int shardCount,
            String workerName,
            String k6Segment,
            int requestedRate,
            int cpuMillicores,
            int memoryMiB
    ) {}

    public record ShardPlan(
            UUID runId,
            UUID attemptId,
            int totalRequestedRate,
            int shardCount,
            int aggregateCpuMillicores,
            int aggregateMemoryMiB,
            List<ShardAssignment> shards
    ) {}

    public static ShardPlan plan(
            UUID runId,
            UUID attemptId,
            int totalRequestedRate,
            int workerCount,
            int perShardCpuMillicores,
            int perShardMemoryMiB,
            int maxAggregateCpuMillicores,
            int maxAggregateMemoryMiB
    ) {
        if (runId == null || attemptId == null) throw new IllegalArgumentException("runId and attemptId are required.");
        if (workerCount < 1 || workerCount > MAX_SHARDS) {
            throw new IllegalArgumentException("workerCount must be in [1, " + MAX_SHARDS + "].");
        }
        if (totalRequestedRate < workerCount) {
            throw new IllegalArgumentException("Total requested rate (" + totalRequestedRate
                    + ") must be >= workerCount (" + workerCount + ") so every shard receives positive load.");
        }
        if (perShardCpuMillicores < 50 || perShardMemoryMiB < 64) {
            throw new IllegalArgumentException("Per-shard generator resources must be >= 50 mCPU and >= 64 MiB.");
        }
        int aggCpu = Math.multiplyExact(workerCount, perShardCpuMillicores);
        int aggMem = Math.multiplyExact(workerCount, perShardMemoryMiB);
        if (aggCpu > maxAggregateCpuMillicores || aggMem > maxAggregateMemoryMiB) {
            throw new IllegalArgumentException("Aggregate generator resources (" + aggCpu + " mCPU, " + aggMem
                    + " MiB) exceed configured aggregate limits (" + maxAggregateCpuMillicores + " mCPU, " + maxAggregateMemoryMiB + " MiB).");
        }

        int baseRate = totalRequestedRate / workerCount;
        int remainder = totalRequestedRate % workerCount;
        String shortAttempt = attemptId.toString().substring(0, 12);

        List<ShardAssignment> shards = new ArrayList<>(workerCount);
        for (int i = 0; i < workerCount; i++) {
            int shardRate = baseRate + (i < remainder ? 1 : 0);
            String segment = i + "/" + workerCount + ":" + (i + 1) + "/" + workerCount;
            String workerName = "lp-" + shortAttempt + "-s" + i;
            UUID shardId = UUID.nameUUIDFromBytes((runId + ":" + attemptId + ":" + i).getBytes(StandardCharsets.UTF_8));
            shards.add(new ShardAssignment(
                    shardId, runId, attemptId, i, workerCount,
                    workerName, segment, shardRate, perShardCpuMillicores, perShardMemoryMiB
            ));
        }
        return new ShardPlan(runId, attemptId, totalRequestedRate, workerCount, aggCpu, aggMem, List.copyOf(shards));
    }
}
