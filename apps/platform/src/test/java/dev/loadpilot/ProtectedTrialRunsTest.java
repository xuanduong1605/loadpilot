package dev.loadpilot;

import dev.loadpilot.experiments.*;
import dev.loadpilot.integrations.WorkerCredentialVerifier;
import dev.loadpilot.measurements.*;
import dev.loadpilot.optimization.ProtectedTrialRuns;
import dev.loadpilot.optimization.TrialRuns.NotYet;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class ProtectedTrialRunsTest {
    private final RunStarts starts = mock(RunStarts.class);
    private final RunIntents runs = mock(RunIntents.class);
    private final MeasurementService measurements = mock(MeasurementService.class);
    private final RuntimeVerificationService verification = mock(RuntimeVerificationService.class);
    private final ProtectedTrialRuns trials = new ProtectedTrialRuns(starts, runs, mock(ExperimentSnapshots.Store.class), measurements, verification);
    private final UUID id = UUID.randomUUID();

    @Test
    void missingRuntimeEvidenceIsRequestedAndAwaitedButARefusedScriptEndsTheSearch() {
        gate(RunStarts.Gate.READY);
        assertThatCode(() -> trials.requireReady(id, "admin")).doesNotThrowAnyException();
        verifyNoInteractions(verification);
        gate(RunStarts.Gate.RUNTIME_EVIDENCE_MISSING);
        assertThatThrownBy(() -> trials.requireReady(id, "admin")).isInstanceOf(NotYet.class);
        verify(verification).enqueueForSystem(id, "OPTIMIZATION", "admin");
        gate(RunStarts.Gate.WORKER_CONNECTION_NOT_READY);
        assertThatThrownBy(() -> trials.requireReady(id, "admin")).isInstanceOf(NotYet.class);
        for (var refused : new RunStarts.Gate[] {RunStarts.Gate.INVALID_SCRIPT_POLICY, RunStarts.Gate.MONITOR_DISABLED, RunStarts.Gate.INVALID_WORKER_BINDING}) {
            gate(refused);
            assertThatThrownBy(() -> trials.requireReady(id, "admin")).isInstanceOf(ExperimentDrafts.Problem.class);
        }
    }

    @Test
    void aFinishedTestWithoutAVerdictIsInvalidAndAnUnevaluatedOneIsAwaited() {
        run(RunLifecycle.Status.RUNNING, "UNEVALUATED");
        assertThat(trials.result(id)).isNull();
        run(RunLifecycle.Status.RECOVERY_REQUIRED, "UNEVALUATED");
        assertThat(trials.result(id)).isNull();
        run(RunLifecycle.Status.COMPLETED, "EVALUATING");
        assertThatThrownBy(() -> trials.result(id)).isInstanceOf(NotYet.class);
        run(RunLifecycle.Status.FAILED, "UNEVALUATED");
        assertThat(trials.result(id).outcome()).isEqualTo(SloVerdict.Outcome.INSUFFICIENT_DATA);
    }

    @Test
    void stoppingATestThatWasNeverCreatedDoesNothing() {
        trials.stop(id, "admin");
        verify(runs, never()).stop(any(), any());
        var run = UUID.randomUUID();
        when(runs.findRequest(id)).thenReturn(run);
        trials.stop(id, "admin");
        verify(runs).stop(run, "admin");
    }

    private void gate(RunStarts.Gate gate) {
        when(starts.readiness(id, true)).thenReturn(new RunStarts.Readiness(gate, gate.message(), null, WorkerCredentialVerifier.State.READY));
    }

    private void run(RunLifecycle.Status status, String verdict) {
        when(runs.get(id)).thenReturn(new RunIntents.Run(id, id, id, id, status, 1, null, id, id, "worker", 60, java.util.List.of(), verdict, null, null));
    }
}
