package dev.loadpilot.integrations;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.audit.TargetAudit;
import dev.loadpilot.experiments.RunIntents;
import dev.loadpilot.fixtures.InspectionFixture;
import dev.loadpilot.targets.Target;
import dev.loadpilot.targets.TargetStore;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.transaction.support.TransactionTemplate;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class ProjectConnectionInheritanceTest {
    @Test void targetWithoutOwnConnectionInheritsProjectClusterAndWorkerCredentials() {
        var database = mock(JdbcTemplate.class);
        when(database.query(anyString(), any(RowMapper.class), any())).thenReturn(List.of());

        var targetId = UUID.randomUUID();
        var targets = mock(TargetStore.class);
        when(targets.get(targetId)).thenReturn(new Target(
                targetId, "order-api", "http://order-service.fixture.svc.cluster.local:8080", "STAGING",
                "fixture", "order-service", "order", null, null, 1, Instant.now(), Instant.now(), null));

        var projects = mock(ProjectStore.class);
        var sharedWorkerView = new ConnectionStore.WorkerView(1, 1, "https://127.0.0.1:16443", "", "loadpilot-workers", "runner", "uid-1", false);
        var sharedView = new ConnectionStore.View(2, "https://127.0.0.1:16443", "", true, "https://127.0.0.1:19090", "", false, Instant.now(), sharedWorkerView);
        var sharedMaterial = new ConnectionStore.Material(2, "https://127.0.0.1:16443", "", "shared-kube-token", "https://127.0.0.1:19090", "", "");
        var sharedKube = new ConnectionStore.KubernetesMaterial(2, "https://127.0.0.1:16443", "", "shared-kube-token");
        var sharedWorkerKube = new ConnectionStore.KubernetesMaterial(1, "https://127.0.0.1:16443", "", "shared-worker-token");

        when(projects.readConnectionViewForNamespace("fixture")).thenReturn(sharedView);
        when(projects.readMaterialForNamespace("fixture")).thenReturn(sharedMaterial);
        when(projects.readInspectionKubeForNamespace("fixture")).thenReturn(sharedKube);
        when(projects.readWorkerKubeForNamespace("fixture")).thenReturn(sharedWorkerKube);

        var store = new ConnectionStore(
                database, targets, mock(TargetAudit.class), mock(SecretCipher.class),
                new EndpointPolicy("https://127.0.0.1:16443", "127.0.0.1"), mock(RunIntents.class), projects);

        var view = store.view(targetId);
        assertThat(view.hasKubernetesToken()).isTrue();
        assertThat(view.inherited()).isTrue();
        assertThat(view.kubernetesUrl()).isEqualTo("https://127.0.0.1:16443");
        assertThat(view.worker()).isNotNull();
        assertThat(view.worker().inherited()).isTrue();
        assertThat(view.worker().namespace()).isEqualTo("loadpilot-workers");
        verify(database, times(1)).query(anyString(), any(RowMapper.class), eq(targetId));
        verify(projects, never()).readMaterialForNamespace("fixture");

        assertThat(store.material(targetId).kubernetesToken()).isEqualTo("shared-kube-token");
        assertThat(store.inspectionKubernetesMaterial(targetId).token()).isEqualTo("shared-kube-token");
        assertThat(store.kubernetesMaterial(targetId).token()).isEqualTo("shared-worker-token");
        // Direct worker view stays null so per-service overrides start at version 0 without conflicting with inherited project worker
        assertThat(store.directWorkerView(targetId)).isNull();
    }

    @Test void projectListUsesSingleLeftJoinQueryWithoutNPlusOne() {
        var database = mock(JdbcTemplate.class);
        when(database.query(anyString(), any(RowMapper.class))).thenReturn(List.of());
        var store = new ProjectStore(database, mock(SecretCipher.class), new EndpointPolicy("https://127.0.0.1:16443", "127.0.0.1"));

        store.list();

        verify(database, times(1)).query(contains("LEFT JOIN project_connection"), any(RowMapper.class));
        verifyNoMoreInteractions(database);
    }

    @Test void saveWorkerVerifiesExternalCredentialBeforeOpeningDbTransaction() {
        var database = mock(JdbcTemplate.class);
        when(database.query(anyString(), any(RowMapper.class), any())).thenReturn(List.of());
        var cipher = mock(SecretCipher.class);
        when(cipher.available()).thenReturn(true);
        var verifier = mock(WorkerCredentialVerifier.class);
        when(verifier.verify(anyString(), anyString(), anyString(), anyString(), any()))
                .thenThrow(new WorkerCredentialVerifier.Failure(WorkerCredentialVerifier.State.AUTHENTICATION_FAILED, "Bad token"));
        var transactions = mock(TransactionTemplate.class);
        var store = new ProjectStore(database, cipher, new EndpointPolicy("https://127.0.0.1:16443", "127.0.0.1"), transactions);

        var input = new ProjectStore.ProjectWorkerInput(0, "https://127.0.0.1:16443", "", "loadpilot-workers", "bad-tok", true);
        assertThatThrownBy(() -> store.saveWorker("fixture", input, verifier, "admin"))
                .isInstanceOf(ConnectionProblem.class);
        verifyNoInteractions(transactions);
    }

    @Test void discoversServicesDirectlyFromProjectSharedConnectionWithoutAnyTarget() throws Exception {
        try (var fixture = new InspectionFixture(0, 0)) {
            var policy = new EndpointPolicy(fixture.origin(), "127.0.0.1");
            var projects = mock(ProjectStore.class);
            when(projects.readInspectionKubeForNamespace("fixture")).thenReturn(
                    new ConnectionStore.KubernetesMaterial(1, fixture.origin(), fixture.ca, "fixture-readonly-token"));

            var inspector = new SystemInspector(
                    mock(TargetStore.class), mock(ConnectionStore.class), policy, new ObjectMapper(), projects);

            var result = inspector.discoverServicesForProject("fixture");
            assertThat(result.status().state()).isEqualTo("READY");
            assertThat(result.services()).hasSize(3);
            assertThat(result.deployments()).hasSize(1);
        }
    }

    @Test void projectCredentialInputsRedactSecretsAndValidateNamespace() {
        var conn = new ProjectStore.ProjectConnectionInput(
                0, "https://127.0.0.1:16443", "", "secret-kube-tok", "", "", "secret-prom-tok", true);
        var worker = new ProjectStore.ProjectWorkerInput(
                0, "https://127.0.0.1:16443", "", "loadpilot-workers", "secret-worker-tok", true);

        assertThat(conn.toString()).doesNotContain("secret-kube-tok", "secret-prom-tok");
        assertThat(worker.toString()).doesNotContain("secret-worker-tok");
        assertThat(ProjectStore.normalizeNamespace("Loadpilot-Lab")).isEqualTo("loadpilot-lab");
        assertThatThrownBy(() -> ProjectStore.normalizeNamespace("bad namespace!"))
                .isInstanceOf(ConnectionProblem.class);
    }
}
