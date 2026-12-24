package dev.loadpilot;

import dev.loadpilot.experiments.ExperimentDrafts;
import dev.loadpilot.integrations.*;
import dev.loadpilot.optimization.ClusterMutationAdapter;
import dev.loadpilot.targets.*;
import dev.loadpilot.workloads.WorkloadControlService;
import dev.loadpilot.workloads.WorkloadModels.*;
import java.util.*;
import org.junit.jupiter.api.*;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.context.*;
import org.springframework.test.web.servlet.*;
import org.springframework.transaction.annotation.Transactional;
import static org.assertj.core.api.Assertions.*;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@SpringBootTest(properties = {
        "platform.username=admin", "platform.password=integration-test-password-123",
        "platform.connections.master-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        "platform.connections.allowed-addresses=127.0.0.1",
        "spring.datasource.url=${TEST_DATABASE_URL:jdbc:postgresql://127.0.0.1:5432/loadpilot_test}",
        "spring.datasource.username=${TEST_DATABASE_USER:loadpilot_test}",
        "spring.datasource.password=${TEST_DATABASE_PASSWORD}"
})
@AutoConfigureMockMvc
@WithMockUser(username = "admin", roles = "OPERATOR")
@Transactional
class ChangeAccessIntegrationTest {
    private static final String NAMESPACE = "change-" + UUID.randomUUID().toString().substring(0, 8);
    private static FakeKubernetes cluster;

    @DynamicPropertySource
    static void properties(DynamicPropertyRegistry registry) throws Exception {
        cluster = new FakeKubernetes(NAMESPACE);
        registry.add("platform.connections.allowed-origins", () -> cluster.origin);
    }

    @AfterAll static void stop() { cluster.close(); }

    @Autowired MockMvc mvc;
    @Autowired JdbcTemplate db;
    @Autowired TargetStore targets;
    @Autowired ConnectionStore connections;
    @Autowired ChangeAccess access;
    @Autowired ClusterMutationAdapter adapter;
    @Autowired WorkloadControlService workloads;
    private Target target;

    @BeforeEach
    void connect() {
        cluster.allowed = FakeKubernetes.NARROW;
        cluster.accountUid = "changer-uid";
        cluster.deploymentUid = "dep-uid-1";
        cluster.replicas = 2;
        cluster.cpuRequest = "500m";
        cluster.cpuLimit = "500m";
        cluster.memory = "256Mi";
        cluster.autoscaled = false;
        cluster.patchStatus = 200;
        cluster.requests.clear();
        target = targets.create(new TargetInput("Change " + UUID.randomUUID(), "http://change.local:8080", "STAGING",
                NAMESPACE, "app-1", "app", "cred-ref", "prom-ref", null), "admin");
        connections.save(target.id(), new ConnectionInput(0, target.revision(), cluster.origin, cluster.ca, "read-token", "", "", "", true), "admin");
        target = targets.get(target.id()); // Saving a connection raises the service revision.
    }

    @Test
    void exactPermissionIsSavedEncryptedAndNeverReturned() throws Exception {
        save("change-token", 0).andExpect(status().isOk()).andExpect(jsonPath("$.state").value("READY"))
                .andExpect(jsonPath("$.version").value(1)).andExpect(jsonPath("$.token").doesNotExist());
        assertThat(db.queryForObject("SELECT kubernetes_token FROM workload_change_access WHERE target_id = ?", String.class, target.id()))
                .doesNotContain("change-token");
        assertThat(mvc.perform(get(path())).andReturn().getResponse().getContentAsString()).doesNotContain("change-token");
        assertThat(adapter.permissionProblem(target.id())).isNull();
        // A stale form cannot replace a newer token.
        save("change-token", 0).andExpect(status().isConflict());
    }

    @Test
    void missingAndExcessPermissionsAreRefusedWithoutSaving() throws Exception {
        for (var needed : FakeKubernetes.NARROW) {
            cluster.allowed = without(needed);
            save("change-token", 0).andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("CHANGE_ACCESS_PERMISSION_MISSING"));
        }
        for (var extra : List.of("patch deployments", "patch deployments app-1 everywhere", "update deployments", "create deployments",
                "delete deployments app-1", "create pods", "create jobs", "get secrets", "create rolebindings")) {
            cluster.allowed = with(extra);
            save("change-token", 0).andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("CHANGE_ACCESS_TOO_BROAD"));
        }
        cluster.allowed = FakeKubernetes.NARROW;
        save("wrong-token", 0).andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("CHANGE_ACCESS_AUTHENTICATION_FAILED"));
        assertThat(access.view(target.id()).state()).isEqualTo(ChangeAccessVerifier.State.NOT_CONFIGURED);
        assertThat(adapter.isConfiguredFor(target.id(), NAMESPACE, "app-1", "app")).isFalse();
        assertThatThrownBy(() -> adapter.openPort(target.id(), NAMESPACE, "app-1", "app", "dep-uid-1")).isInstanceOf(ConnectionProblem.class);
    }

    @Test
    void wrongTargetIsRefusedAndAnEditedServiceMakesThePermissionStale() throws Exception {
        save("change-token", 0).andExpect(status().isOk());
        assertThat(adapter.isConfiguredFor(target.id(), NAMESPACE, "app-1", "app")).isTrue();
        assertThat(adapter.isConfiguredFor(target.id(), NAMESPACE, "app-2", "app")).isFalse();
        assertThatThrownBy(() -> adapter.openPort(target.id(), NAMESPACE, "app-2", "app", "dep-uid-1"))
                .isInstanceOf(ConnectionProblem.class).hasMessageContaining("different Deployment");
        // Even a port for the right service cannot be pointed at another Deployment.
        try (var port = adapter.openPort(target.id(), NAMESPACE, "app-1", "app", "dep-uid-1")) {
            var other = new WorkloadScope(NAMESPACE, "app-2", "app");
            assertThatThrownBy(() -> port.inspect(other)).isInstanceOf(IllegalStateException.class);
        }
        db.update("UPDATE registered_target SET deployment = 'app-2' WHERE id = ?", target.id());
        assertThat(access.view(target.id()).state()).isEqualTo(ChangeAccessVerifier.State.STALE);
    }

    @Test
    void expiredTokenAndPermissionLostLaterAreReported() throws Exception {
        save("change-token", 0).andExpect(status().isOk());
        cluster.allowed = without("patch deployments app-1");
        assertThat(adapter.permissionProblem(target.id())).contains("may not change this Deployment");
        cluster.allowed = FakeKubernetes.NARROW;
        cluster.accountUid = "someone-else";
        assertThat(adapter.permissionProblem(target.id())).contains("account was replaced");
        db.update("UPDATE workload_change_access SET token_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 minute' WHERE target_id = ?", target.id());
        assertThat(access.view(target.id()).state()).isEqualTo(ChangeAccessVerifier.State.EXPIRED);
        assertThat(adapter.isConfiguredFor(target.id(), NAMESPACE, "app-1", "app")).isFalse();
    }

    @Test
    void changesAndRestoresOnlyReplicasAndCpuThroughTheRealClient() throws Exception {
        save("change-token", 0).andExpect(status().isOk());
        try (var port = adapter.openPort(target.id(), NAMESPACE, "app-1", "app", "dep-uid-1")) {
            var session = workloads.acquireAndSnapshot(target.id(), "test", 600, port, "admin");
            var applied = WorkloadSteps.apply(workloads, session.id(), session.fencingGeneration(), ControlledFields.coupled(3, 250), port, "admin");
            assertThat(applied.mutationState()).isEqualTo(MutationState.APPLIED);
            assertThat(List.of(cluster.replicas, cluster.cpuRequest, cluster.cpuLimit, cluster.memory)).isEqualTo(List.of(3, "250m", "250m", "256Mi"));

            // While the service still has to be restored, the permission can be renewed but not removed or swapped.
            mvc.perform(delete(path()).with(csrf())).andExpect(status().isConflict());
            save("change-token", 1).andExpect(status().isOk());
            cluster.accountUid = "another-account";
            save("change-token", 2).andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("CHANGE_ACCESS_IN_USE"));

            var restored = WorkloadSteps.restore(workloads, session.id(), session.fencingGeneration(), port, "admin");
            assertThat(restored.restorationState()).isEqualTo(RestorationState.RESTORED);
        }
        assertThat(List.of(cluster.replicas, cluster.cpuRequest, cluster.cpuLimit, cluster.memory)).isEqualTo(List.of(2, "500m", "500m", "256Mi"));
        assertThat(cluster.requests).hasSize(2).allMatch(sent -> sent.startsWith("application/strategic-merge-patch+json") && !sent.contains("memory"));
        mvc.perform(delete(path()).with(csrf())).andExpect(status().isOk()).andExpect(jsonPath("$.state").value("NOT_CONFIGURED"));
    }

    @Test
    void autoscaledServiceAndRecreatedDeploymentAreRefused() throws Exception {
        save("change-token", 0).andExpect(status().isOk());
        try (var port = adapter.openPort(target.id(), NAMESPACE, "app-1", "app", "dep-uid-1")) {
            cluster.autoscaled = true;
            assertThatThrownBy(() -> workloads.acquireAndSnapshot(target.id(), "test", 600, port, "admin"))
                    .isInstanceOf(ExperimentDrafts.Problem.class).hasMessageContaining("HorizontalPodAutoscaler");
            cluster.autoscaled = false;
            var scope = new WorkloadScope(NAMESPACE, "app-1", "app");
            assertThatThrownBy(() -> port.patchControlledFields(scope, "older-uid", ControlledFields.coupled(3, 250))).isInstanceOf(IllegalStateException.class);
            cluster.patchStatus = 403;
            assertThatThrownBy(() -> port.patchControlledFields(scope, "dep-uid-1", ControlledFields.coupled(3, 250))).hasMessageContaining("does not allow");
        }
        assertThat(cluster.replicas).isEqualTo(2);
    }

    private ResultActions save(String token, long version) throws Exception {
        return mvc.perform(put(path()).with(csrf()).contentType("application/json")
                .content("{\"version\":%d,\"targetRevision\":%d,\"token\":\"%s\"}".formatted(version, target.revision(), token)));
    }
    private String path() { return "/api/integrations/targets/" + target.id() + "/change-access"; }
    private static Set<String> with(String extra) { var set = new HashSet<>(FakeKubernetes.NARROW); set.add(extra); return set; }
    private static Set<String> without(String needed) { var set = new HashSet<>(FakeKubernetes.NARROW); set.remove(needed); return set; }
}
