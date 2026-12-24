package dev.loadpilot.optimization;

import dev.loadpilot.measurements.SloVerdict;
import java.util.UUID;

/** The load tests of an optimization. They use the same protected start, measurement and verdict as any other run. */
public interface TrialRuns {
    record Result(SloVerdict.Outcome outcome, Double latencyMs, Double errorRatio, Double achievedRate, String note) {}

    /** The next test cannot start or be read yet. Trying again later may work. */
    final class NotYet extends RuntimeException {
        public NotYet(String message) { super(message, null, false, false); }
    }

    /** Returns normally when a test may start now. Any exception other than NotYet means it never will. */
    void requireReady(UUID snapshotId, String actor);

    /** The same key always returns the same run. */
    UUID start(UUID snapshotId, UUID requestKey, String label, String actor);

    /** Null while the test is still running. */
    Result result(UUID runId);

    /** Stops the run of this key if it was ever created. */
    void stop(UUID requestKey, String actor);
}
