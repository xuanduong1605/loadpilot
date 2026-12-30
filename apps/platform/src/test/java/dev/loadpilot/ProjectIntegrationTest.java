package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.integrations.ConnectionStore;
import dev.loadpilot.integrations.ProjectStore;
import dev.loadpilot.integrations.WorkerCredentialVerifier;
import dev.loadpilot.targets.TargetInput;
import dev.loadpilot.targets.TargetStore;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.transaction.annotation.Transactional;
import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.when;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@SpringBootTest(properties = {
        "platform.username=admin", "platform.password=integration-test-password-123",
        "platform.connections.master-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        "platform.connections.allowed-origins=https://127.0.0.1:18443,https://127.0.0.1:18444",
        "platform.connections.allowed-addresses=127.0.0.1",
        "spring.datasource.url=${TEST_DATABASE_URL:jdbc:postgresql://127.0.0.1:5432/loadpilot_test}",
        "spring.datasource.username=${TEST_DATABASE_USER:loadpilot_test}",
        "spring.datasource.password=${TEST_DATABASE_PASSWORD}"
})
@AutoConfigureMockMvc
@WithMockUser(username = "admin", roles = "OPERATOR")
@Transactional
class ProjectIntegrationTest {
    @Autowired MockMvc mvc;
    @Autowired ProjectStore projects;
    @Autowired ConnectionStore connections;
    @Autowired TargetStore targets;
    @Autowired JdbcTemplate db;
    @Autowired ObjectMapper json;
    @MockitoBean WorkerCredentialVerifier verifier;

    @BeforeEach
    void workerStub() throws Exception {
        when(verifier.verify(anyString(), anyString(), anyString(), anyString(), nullable(List.class)))
                .thenAnswer(call -> {
                    String token = call.getArgument(2);
                    return new WorkerCredentialVerifier.Identity(
                            "system:serviceaccount:loadpilot-workers:runner",
                            token.contains("other") ? "uid-other" : "uid-same");
                });
    }

    @Test
    void batchRegistrationFindsExistingServicesBeyondTheNewestHundred() throws Exception {
        String ns = "proj-" + UUID.randomUUID().toString().substring(0, 8);
        targets.create(new TargetInput("oldest-" + ns, "http://shop.local:8080", "STAGING", ns, "shop-api", "api", null, null, null), "admin");
        db.update("UPDATE registered_target SET created_at = created_at - INTERVAL '1 day' WHERE namespace = ?", ns);
        for (int i = 0; i < 100; i++)
            targets.create(new TargetInput("newer-" + i + "-" + ns, "http://shop.local:8080", "STAGING", "other-" + ns.substring(5), "api-" + i, "api", null, null, null), "admin");

        mvc.perform(post("/api/projects/" + ns + "/services/batch").with(csrf()).contentType("application/json")
                        .content("""
                                {"services":[{"name":"renamed-%s","baseUrl":"http://shop.local:8080","deployment":"shop-api","container":"api"}]}
                                """.formatted(ns)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.created.length()").value(0))
                .andExpect(jsonPath("$.skipped[0]").value("renamed-" + ns));
    }

    @Test
    void projectConnectionInheritsMarksInheritedAndPreservesCustomCa() throws Exception {
        String ns = "proj-" + UUID.randomUUID().toString().substring(0, 8);
        mvc.perform(put("/api/projects/" + ns).with(csrf()).contentType("application/json")
                        .content(json.writeValueAsString(new ProjectStore.UpsertInput("Shop Lab", "http://shop.local:8080", false))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.namespace").value(ns))
                .andExpect(jsonPath("$.name").value("Shop Lab"));

        var connBody = json.createObjectNode()
                .put("revision", 0)
                .put("kubernetesUrl", "https://127.0.0.1:18443")
                .put("kubernetesCa", "")
                .put("kubernetesToken", "proj-kube-token")
                .put("prometheusUrl", "https://127.0.0.1:18444")
                .put("prometheusCa", "")
                .put("prometheusToken", "proj-prom-token")
                .put("readOnlyAcknowledged", true);
        mvc.perform(put("/api/projects/" + ns + "/connection").with(csrf()).contentType("application/json")
                        .content(connBody.toString()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.hasClusterConnection").value(true))
                .andExpect(jsonPath("$.kubernetesCa").value(""))
                .andExpect(jsonPath("$.prometheusCa").value(""));

        var target = targets.create(new TargetInput("svc-" + ns, "http://shop.local:8080/api", "STAGING",
                ns, "shop-api", "api", null, null, null), "admin");

        var inherited = connections.view(target.id());
        assertThat(inherited.inherited()).isTrue();
        assertThat(inherited.hasKubernetesToken()).isTrue();
        assertThat(inherited.kubernetesUrl()).isEqualTo("https://127.0.0.1:18443");

        // Per-service override starts at direct revision 0 and flips inherited=false.
        var overrideBody = json.createObjectNode()
                .put("revision", 0)
                .put("targetRevision", target.revision())
                .put("kubernetesUrl", "https://127.0.0.1:18443")
                .put("kubernetesCa", "")
                .put("kubernetesToken", "direct-token")
                .put("prometheusUrl", "")
                .put("prometheusCa", "")
                .put("prometheusToken", "")
                .put("readOnlyAcknowledged", true);
        mvc.perform(put("/api/integrations/targets/" + target.id() + "/connection").with(csrf())
                        .contentType("application/json").content(overrideBody.toString()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.inherited").value(false));
    }

    @Test
    void projectWorkerRenewalPreservesRevisionAndEnforcesBodyLimit() throws Exception {
        String ns = "wrk-" + UUID.randomUUID().toString().substring(0, 8);
        var worker = json.createObjectNode()
                .put("version", 0)
                .put("url", "https://127.0.0.1:18443")
                .put("ca", "")
                .put("namespace", "loadpilot-workers")
                .put("token", "initial-worker-token")
                .put("scopeAcknowledged", true);

        mvc.perform(put("/api/projects/" + ns + "/worker").with(csrf()).contentType("application/json")
                        .content(worker.toString()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.worker.revision").value(1))
                .andExpect(jsonPath("$.worker.version").value(1));

        // Renewing token for the exact same identity keeps revision=1 while incrementing version=2.
        worker.put("version", 1).put("token", "renewed-worker-token");
        mvc.perform(put("/api/projects/" + ns + "/worker").with(csrf()).contentType("application/json")
                        .content(worker.toString()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.worker.revision").value(1))
                .andExpect(jsonPath("$.worker.version").value(2));

        // Changing to a different ServiceAccount UID increments revision=2 and version=3.
        worker.put("version", 2).put("token", "other-account-token");
        mvc.perform(put("/api/projects/" + ns + "/worker").with(csrf()).contentType("application/json")
                        .content(worker.toString()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.worker.revision").value(2))
                .andExpect(jsonPath("$.worker.version").value(3));

        // Oversized payload against /api/projects/ is rejected with 413 REQUEST_TOO_LARGE.
        mvc.perform(put("/api/projects/" + ns).with(csrf()).contentType("application/json")
                        .content("{\"name\":\"" + "x".repeat(33000) + "\"}"))
                .andExpect(status().isPayloadTooLarge())
                .andExpect(jsonPath("$.code").value("REQUEST_TOO_LARGE"));
    }

    @Test
    void targetCreateAutoEnsuresProjectRowAndDeleteRejectsNonEmptyProject() throws Exception {
        String ns = "auto-" + UUID.randomUUID().toString().substring(0, 8);
        var target = targets.create(new TargetInput("auto-svc-" + ns, "http://auto.local:8080", "STAGING",
                ns, "auto-deploy", "app", null, null, null), "admin");

        mvc.perform(get("/api/projects/" + ns))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.namespace").value(ns));

        mvc.perform(delete("/api/projects/" + ns).with(csrf()))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("PROJECT_NOT_EMPTY"));

        targets.archive(target.id(), target.revision(), "admin");
        mvc.perform(delete("/api/projects/" + ns).with(csrf()))
                .andExpect(status().isOk());
    }
}
