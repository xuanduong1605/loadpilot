package dev.loadpilot.integrations;

import dev.loadpilot.targets.Target;
import dev.loadpilot.targets.TargetInput;
import dev.loadpilot.targets.TargetStore;
import java.time.Instant;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.mockito.InOrder;
import org.springframework.transaction.support.TransactionCallback;
import org.springframework.transaction.support.TransactionTemplate;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class SystemRegistrationWorkerUnitTest {
    private static TargetInput systemInput() {
        return new TargetInput("api-service", "http://127.0.0.1:18080/health", "STAGING",
                "fixture", "fixture-api", "api", null, null, null);
    }

    private static ConnectionInput connectionInput() {
        return new ConnectionInput(0, 1, "https://127.0.0.1:18443", "", "fixture-readonly-token",
                "", "", "", true);
    }

    private static ConnectionApi.ExecutionCredential workerInput() {
        return new ConnectionApi.ExecutionCredential(0, 1, "https://127.0.0.1:18444", "",
                "loadpilot-workers", "worker-token-123", true);
    }

    @SuppressWarnings("unchecked")
    private static TransactionTemplate immediateTx() {
        var tx = mock(TransactionTemplate.class);
        when(tx.execute(any())).thenAnswer(inv -> ((TransactionCallback<?>) inv.getArgument(0)).doInTransaction(null));
        return tx;
    }

    @Test void verifiesWorkerOutsideTransactionAndBindsTargetRevisionAfterConnectionSave() {
        var targets = mock(TargetStore.class);
        var connections = mock(ConnectionStore.class);
        var cipher = mock(SecretCipher.class);
        var verifier = mock(WorkerCredentialVerifier.class);
        var tx = immediateTx();

        UUID id = UUID.fromString("00000001-0000-4000-8000-000000000099");
        Target created = new Target(id, "api-service", "http://127.0.0.1:18080/health", "STAGING",
                "fixture", "fixture-api", "api", null, null, 1L, Instant.now(), Instant.now(), null);
        Target bound = new Target(id, "api-service", "http://127.0.0.1:18080/health", "STAGING",
                "fixture", "fixture-api", "api", id.toString(), null, 2L, Instant.now(), Instant.now(), null);

        when(cipher.available()).thenReturn(true);
        when(connections.validateWorkerEndpoint("https://127.0.0.1:18444", "")).thenReturn("https://127.0.0.1:18444");
        var identity = new WorkerCredentialVerifier.Identity("system:serviceaccount:loadpilot-workers:runner", "uid-1");
        when(verifier.verify("https://127.0.0.1:18444", "", "worker-token-123", "loadpilot-workers", null)).thenReturn(identity);
        when(targets.create(any(), eq("admin"))).thenReturn(created);
        when(targets.get(id)).thenReturn(bound);

        var registration = new SystemRegistration(targets, connections, cipher, verifier, tx);
        Target result = registration.register(new SystemRegistration.Input(systemInput(), connectionInput(), workerInput()), "admin");

        assertThat(result).isSameAs(bound);
        InOrder order = inOrder(verifier, tx, targets, connections);
        order.verify(verifier).verify("https://127.0.0.1:18444", "", "worker-token-123", "loadpilot-workers", null);
        order.verify(tx).execute(any());
        order.verify(targets).create(any(), eq("admin"));
        order.verify(connections).save(eq(id), any(), eq("admin"));
        order.verify(connections).saveExecutionCredential(eq(id),
                argThat(cred -> cred.targetRevision() == 2L && cred.version() == 0L),
                eq("https://127.0.0.1:18444"), eq(identity), eq(false), eq("admin"));
    }

    @Test void workerVerificationFailureAbortsBeforeStartingTransaction() {
        var targets = mock(TargetStore.class);
        var connections = mock(ConnectionStore.class);
        var cipher = mock(SecretCipher.class);
        var verifier = mock(WorkerCredentialVerifier.class);
        var tx = immediateTx();

        when(cipher.available()).thenReturn(true);
        when(connections.validateWorkerEndpoint("https://127.0.0.1:18444", "")).thenReturn("https://127.0.0.1:18444");
        when(verifier.verify(any(), any(), any(), any(), isNull()))
                .thenThrow(new WorkerCredentialVerifier.Failure(WorkerCredentialVerifier.State.PERMISSION_DENIED, "Denied"));

        var registration = new SystemRegistration(targets, connections, cipher, verifier, tx);
        assertThatThrownBy(() -> registration.register(new SystemRegistration.Input(systemInput(), null, workerInput()), "admin"))
                .isInstanceOf(ConnectionProblem.class)
                .hasFieldOrPropertyWithValue("code", "WORKER_PERMISSION_DENIED");
        verifyNoInteractions(tx, targets);
    }

    @Test void rejectsInputWithNeitherConnectionNorWorker() {
        var registration = new SystemRegistration(mock(TargetStore.class), mock(ConnectionStore.class),
                mock(SecretCipher.class), mock(WorkerCredentialVerifier.class), immediateTx());
        assertThatThrownBy(() -> registration.register(new SystemRegistration.Input(systemInput(), null, null), "admin"))
                .isInstanceOf(ConnectionProblem.class)
                .hasFieldOrPropertyWithValue("code", "CONNECTION_INVALID");
    }
}
