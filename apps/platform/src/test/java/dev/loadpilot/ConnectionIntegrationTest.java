package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import dev.loadpilot.audit.TargetAudit;
import dev.loadpilot.integrations.ConnectionStore;
import dev.loadpilot.integrations.WorkerCredentialVerifier;
import dev.loadpilot.integrations.k6.ExecutionClusterClients;
import dev.loadpilot.shared.HttpRequestLog;
import dev.loadpilot.targets.*;
import java.io.IOException;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.UUID;
import okhttp3.tls.HeldCertificate;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.filter.OncePerRequestFilter;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.hamcrest.Matchers.containsString;
import static org.hamcrest.Matchers.not;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.when;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@SpringBootTest(properties={"platform.username=admin","platform.password=integration-test-password-123",
        "platform.connections.master-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        "platform.connections.allowed-origins=https://127.0.0.1:18443,https://127.0.0.1:18444", "platform.connections.allowed-addresses=127.0.0.1",
        "spring.datasource.url=${TEST_DATABASE_URL:jdbc:postgresql://127.0.0.1:5432/loadpilot_test}",
        "spring.datasource.username=${TEST_DATABASE_USER:loadpilot_test}","spring.datasource.password=${TEST_DATABASE_PASSWORD}"})
@AutoConfigureMockMvc @WithMockUser(username="admin",roles="OPERATOR") @Transactional
class ConnectionIntegrationTest {
    @Autowired ConnectionStore connections;
    @Autowired MockMvc mvc; @Autowired TargetStore targets; @Autowired JdbcTemplate database; @Autowired ObjectMapper json;
    @MockitoSpyBean TargetAudit audit;
    @MockitoBean WorkerCredentialVerifier verifier;
    @MockitoBean ExecutionClusterClients clusters;
    @BeforeEach void workerIdentityFixture() throws Exception {
        when(verifier.verify(anyString(),anyString(),anyString(),anyString(),nullable(List.class))).thenAnswer(call -> {
            String token=call.getArgument(2);
            return new WorkerCredentialVerifier.Identity("system:serviceaccount:fixture:worker", token.equals("other-account-token") ? "other-uid" : "worker-uid");
        });
    }
    @Autowired @Qualifier("connectionRequestLimit")
    FilterRegistrationBean<OncePerRequestFilter> bodyLimit;
    Target create() { return targets.create(new TargetInput("Connection fixture " + UUID.randomUUID(),"https://fixture.example.invalid","STAGING","fixture","fixture-api","api",null,null,null),"admin"); }
    @Test void kubernetesMaterialDecryptsOnlyRequiredCredentialAndRedactsDisplay() throws Exception {
        var target=create();
        mvc.perform(put("/api/integrations/targets/"+target.id()+"/connection").with(csrf()).contentType("application/json").content(input(0,1).toString())).andExpect(status().isOk());
        database.update("UPDATE system_connection SET prometheus_token='unreadable-unused-fixture' WHERE target_id=?",target.id());
        var material=connections.material(target.id());
        assertThat(material.revision()).isEqualTo(1);assertThat(material.kubernetesToken()).isEqualTo("fixture-readonly-token");
        assertThat(material.kubernetesUrl()).isEqualTo("https://127.0.0.1:18443");assertThat(material.toString()).doesNotContain("fixture-readonly-token");
    }
    ObjectNode input(long revision,long targetRevision) { return json.createObjectNode().put("revision",revision).put("targetRevision",targetRevision)
            .put("kubernetesUrl","https://127.0.0.1:18443").put("kubernetesCa","").put("kubernetesToken","fixture-readonly-token")
            .put("prometheusUrl","").put("prometheusCa","").put("prometheusToken","").put("readOnlyAcknowledged",true); }
    @Test void savesEncryptedWriteOnlyTokensBindsReferencesAndRejectsLostUpdates() throws Exception {
        var target = create(); String url="/api/integrations/targets/"+target.id()+"/connection";
        mvc.perform(get(url)).andExpect(status().isOk()).andExpect(jsonPath("$.revision").value(0));
        mvc.perform(put(url).with(csrf()).contentType("application/json").content(input(0,1).toString()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.revision").value(1)).andExpect(jsonPath("$.hasKubernetesToken").value(true))
                .andExpect(jsonPath("$.kubernetesToken").doesNotExist());
        String sealed = database.queryForObject("SELECT kubernetes_token FROM system_connection WHERE target_id=?",String.class,target.id());
        assertThat(sealed).doesNotContain("fixture-readonly-token");
        assertThat(targets.get(target.id()).credentialRef()).isEqualTo(target.id().toString());
        mvc.perform(get(url)).andExpect(content().string(not(containsString("fixture-readonly-token"))));
        mvc.perform(put(url).with(csrf()).contentType("application/json").content(input(1,2).put("kubernetesToken","").toString()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.revision").value(2));
        assertThat(database.queryForObject("SELECT kubernetes_token FROM system_connection WHERE target_id=?",String.class,target.id())).isEqualTo(sealed);
        mvc.perform(put(url).with(csrf()).contentType("application/json").content(input(2,2).put("kubernetesToken","").put("kubernetesUrl","https://127.0.0.1:18444").toString()))
                .andExpect(status().isBadRequest()).andExpect(jsonPath("$.code").value("REPLACEMENT_TOKEN_REQUIRED"));
        mvc.perform(put(url).with(csrf()).contentType("application/json").content(input(1,2).toString())).andExpect(status().isConflict());
        assertThat(database.queryForObject("SELECT count(*) FROM access_audit WHERE action='CONNECTION_SAVED' AND object_id=?",Integer.class,target.id())).isEqualTo(2);
    }
    @Test void workerConnectionUsesAnIndependentEndpointAndRevision() throws Exception {
        var target = create();
        String base = "/api/integrations/targets/" + target.id();
        mvc.perform(put(base + "/connection").with(csrf()).contentType("application/json").content(input(0, 1).toString()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.worker").doesNotExist());
        assertThat(connections.kubernetesMaterial(target.id())).isNull();
        mvc.perform(put(base + "/execution-credential").with(csrf()).contentType("application/json")
                .content(executionInput(0, 2).toString()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.revision").value(1))
                .andExpect(jsonPath("$.worker.revision").value(1)).andExpect(jsonPath("$.worker.version").value(1))
                .andExpect(jsonPath("$.worker.url").value("https://127.0.0.1:18444"))
                .andExpect(content().string(not(containsString("fixture-worker-token"))));
        assertThat(connections.kubernetesMaterial(target.id()).token()).isEqualTo("fixture-worker-token");
        assertThat(connections.kubernetesMaterial(target.id()).url()).isEqualTo("https://127.0.0.1:18444");
        assertThat(connections.material(target.id()).kubernetesToken()).isEqualTo("fixture-readonly-token");
        assertThat(database.queryForObject("SELECT kubernetes_token FROM worker_connection WHERE target_id=?",
                String.class, target.id())).isNotBlank().doesNotContain("fixture-worker-token");
        mvc.perform(put(base + "/execution-credential").with(csrf()).contentType("application/json")
                .content(executionInput(0, 2).toString())).andExpect(status().isConflict());
        mvc.perform(put(base + "/connection").with(csrf()).contentType("application/json")
                .content(input(1, 2).put("kubernetesToken", "second-inspection-token").toString()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.revision").value(2))
                .andExpect(jsonPath("$.worker.revision").value(1)).andExpect(jsonPath("$.worker.version").value(1));
        assertThat(targets.get(target.id()).revision()).isEqualTo(2);
        assertThat(connections.kubernetesMaterial(target.id()).token()).isEqualTo("fixture-worker-token");
    }

    @Test void workerTokenRequiresDirectLoopbackOrHttpsAndSupportsSameAccountRenewalDuringRecovery() throws Exception {
        var target = create();
        String path = "/api/integrations/targets/" + target.id() + "/execution-credential";
        var initial = executionInput(0, 1);
        mvc.perform(put(path).with(csrf()).with(anonymous()).contentType("application/json").content(initial.toString()))
                .andExpect(status().isUnauthorized());
        mvc.perform(put(path).contentType("application/json").content(initial.toString())).andExpect(status().isForbidden());
        mvc.perform(put(path).with(csrf()).header("X-Forwarded-Proto", "http")
                .contentType("application/json").content(initial.toString()))
                .andExpect(status().isBadRequest()).andExpect(jsonPath("$.code").value("SECURE_TRANSPORT_REQUIRED"));
        mvc.perform(put(path).with(csrf()).with(request -> { request.setServerName("public.example.invalid"); return request; })
                .contentType("application/json").content(initial.toString()))
                .andExpect(status().isBadRequest()).andExpect(jsonPath("$.code").value("SECURE_TRANSPORT_REQUIRED"));
        mvc.perform(put(path).with(csrf()).contentType("application/json")
                .content(initial.deepCopy().put("scopeAcknowledged", false).toString())).andExpect(status().isBadRequest());
        mvc.perform(put(path).secure(true).with(csrf()).header("X-Forwarded-Proto", "https")
                .contentType("application/json").content(initial.toString())).andExpect(status().isOk());

        var draft = UUID.randomUUID();
        var snapshot = UUID.randomUUID();
        var run = UUID.randomUUID();
        database.update("INSERT INTO experiment_draft(id,target_id,settings,created_by) VALUES (?,?,'{}','admin')", draft, target.id());
        database.update("""
                INSERT INTO experiment_input_snapshot(id,draft_id,draft_revision,sha256,inputs_json,created_by)
                VALUES (?,?,1,?,'{}','admin')
                """, snapshot, draft, "a".repeat(64));
        database.update("""
                INSERT INTO experiment_run(id,snapshot_id,target_id,request_key,status,deadline_at,created_by)
                VALUES (?,?,?,?,'RECOVERY_REQUIRED',CURRENT_TIMESTAMP + INTERVAL '1 minute','admin')
                """, run, snapshot, target.id(), UUID.randomUUID());
        var binding = new ExecutionClusterClients.Binding(target.id(), 1, "https://127.0.0.1:18444", List.of("127.0.0.1"),
                "fixture", List.of("RECOVER"), "a".repeat(64));
        when(clusters.binding(target.id(), "fixture")).thenThrow(new ExecutionClusterClients.Problem(409, "stale"));
        mvc.perform(put(path).with(csrf()).contentType("application/json").content(executionInput(1, 1).toString()))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("CONNECTION_IN_USE"));
        doReturn(binding).when(clusters).binding(target.id(), "fixture");
        when(clusters.workerCheckAddresses(binding)).thenReturn(List.of(InetAddress.getByName("127.0.0.1")));
        mvc.perform(put(path).with(csrf()).contentType("application/json")
                .content(executionInput(1, 1).put("token", "other-account-token").toString()))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("CONNECTION_IN_USE"));
        mvc.perform(put(path).with(csrf()).contentType("application/json")
                .content(executionInput(1, 1).put("url", "https://127.0.0.1:18443").toString()))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("CONNECTION_IN_USE"));
        mvc.perform(put(path).with(csrf()).contentType("application/json")
                .content(executionInput(1, 1).put("token", "renewed-worker-token").toString()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.worker.revision").value(1))
                .andExpect(jsonPath("$.worker.version").value(2));
        assertThat(connections.kubernetesMaterial(target.id()).token()).isEqualTo("renewed-worker-token");
        assertThat(database.queryForObject("SELECT status FROM experiment_run WHERE id=?", String.class, run)).isEqualTo("RECOVERY_REQUIRED");
    }

    private ObjectNode executionInput(long version, long targetRevision) {
        return json.createObjectNode().put("version", version).put("targetRevision", targetRevision)
                .put("url", "https://127.0.0.1:18444").put("ca", "").put("namespace", "fixture")
                .put("token", "fixture-worker-token").put("scopeAcknowledged", true);
    }

    @Test void deniesUnapprovedOriginsInvalidCertificatesCsrfAndPublicHttpWithoutLeakingInput() throws Exception {
        var target=create(); String url="/api/integrations/targets/"+target.id()+"/connection";
        mvc.perform(put(url).with(csrf()).contentType("application/json").content(input(0,1).put("kubernetesUrl","https://unrelated.example.invalid").toString()))
                .andExpect(status().isForbidden()).andExpect(jsonPath("$.code").value("DESTINATION_DENIED"));
        mvc.perform(put(url).with(csrf()).contentType("application/json").content(input(0,1).put("kubernetesCa","private-invalid-certificate").toString()))
                .andExpect(status().isBadRequest()).andExpect(content().string(not(containsString("private-invalid-certificate"))));
        String ca = new HeldCertificate.Builder().commonName("certificate-only-fixture").build().certificatePem();
        mvc.perform(put(url).with(csrf()).contentType("application/json").content(input(0,1).put("kubernetesCa",ca+"\n-----BEGIN PRIVATE KEY-----\nZmFrZQ==\n-----END PRIVATE KEY-----").toString()))
                .andExpect(status().isBadRequest());
        mvc.perform(put(url).contentType("application/json").content(input(0,1).toString())).andExpect(status().isForbidden());
        mvc.perform(put(url).with(csrf()).contentType("application/json").content(input(0,1).put("readOnlyAcknowledged",false).toString())).andExpect(status().isBadRequest());
        mvc.perform(put(url).with(csrf()).with(request->{request.setServerName("public.example.invalid");return request;}).contentType("application/json").content(input(0,1).toString()))
                .andExpect(status().isBadRequest()).andExpect(jsonPath("$.code").value("SECURE_TRANSPORT_REQUIRED"));
        mvc.perform(get(url).with(anonymous())).andExpect(status().isUnauthorized());
        assertThat(database.queryForObject("SELECT count(*) FROM system_connection WHERE target_id=?",Integer.class,target.id())).isZero();
    }
    @Test void credentialTransportPreflightMatchesTheWriteGuard() throws Exception {
        String config = "/api/integrations/config";
        mvc.perform(get(config)).andExpect(jsonPath("$.secureTransport").value(true));
        mvc.perform(get(config).header("X-Forwarded-Proto", "http"))
                .andExpect(jsonPath("$.secureTransport").value(false));
        mvc.perform(get(config).secure(true).header("X-Forwarded-Proto", "https"))
                .andExpect(jsonPath("$.secureTransport").value(true));
    }
    @Test void oversizedRequestsAreBoundedBeforeCredentialDeserialization() throws Exception {
        var target=create(); String url="/api/integrations/targets/"+target.id()+"/connection";
        mvc.perform(put(url).with(csrf()).contentType("application/json").content("x".repeat(32769)))
                .andExpect(status().isPayloadTooLarge()).andExpect(jsonPath("$.code").value("REQUEST_TOO_LARGE"))
                .andExpect(header().exists(HttpRequestLog.HEADER));
        var chunked = new MockHttpServletRequest("PUT",url) {
            @Override public long getContentLengthLong() { return -1; }
        };
        chunked.setContent("x".repeat(32769).getBytes(StandardCharsets.UTF_8));
        bodyLimit.getFilter().doFilter(chunked,new MockHttpServletResponse(),(request,response)->
                assertThatThrownBy(()->request.getInputStream().readAllBytes()).isInstanceOf(IOException.class));
    }
    @Test void unreadableCredentialReportsUnavailableWithoutPretendingTheProfileChanged() throws Exception {
        var target=create();String base="/api/integrations/targets/"+target.id();
        mvc.perform(put(base+"/connection").with(csrf()).contentType("application/json").content(input(0,1).toString())).andExpect(status().isOk());
        database.update("UPDATE system_connection SET kubernetes_token='unreadable-ciphertext' WHERE target_id=?",target.id());
        mvc.perform(get(base+"/status")).andExpect(status().isOk()).andExpect(jsonPath("$.connectionRevision").value(1))
                .andExpect(jsonPath("$.kubernetes.state").value("CONNECTION_UNAVAILABLE")).andExpect(jsonPath("$.pods.length()").value(0))
                .andExpect(content().string(not(containsString("unreadable-ciphertext"))));
    }
    @Test @Transactional(propagation=Propagation.NOT_SUPPORTED)
    void failedAuditRollsBackEncryptedProfileAndTargetReferenceTogether() throws Exception {
        var target=create();
        try {
            doThrow(new DataAccessResourceFailureException("private-audit-detail"))
                    .when(audit).record(anyString(),eq("CONNECTION_SAVED"),eq(target.id()));
            mvc.perform(put("/api/integrations/targets/"+target.id()+"/connection").with(csrf()).contentType("application/json").content(input(0,1).toString()))
                    .andExpect(status().isServiceUnavailable()).andExpect(jsonPath("$.code").value("CONNECTION_UNAVAILABLE"));
            assertThat(database.queryForObject("SELECT count(*) FROM system_connection WHERE target_id=?",Integer.class,target.id())).isZero();
            assertThat(targets.get(target.id()).credentialRef()).isNull();
            assertThat(targets.get(target.id()).revision()).isEqualTo(1);
        } finally {
            database.update("DELETE FROM access_audit WHERE object_id=?",target.id());
            database.update("DELETE FROM registered_target WHERE id=?",target.id());
        }
    }
    @Test void connectionViewSurfacesIndependentInspectionAndWorkerTokenExpiries() throws Exception {
        var target = create();
        String base = "/api/integrations/targets/" + target.id();
        long pastExp = java.time.Instant.now().minusSeconds(600).getEpochSecond();
        long futureExp = java.time.Instant.now().plusSeconds(3600).getEpochSecond();
        String expiredInspectionJwt = fakeJwt(pastExp);
        String validWorkerJwt = fakeJwt(futureExp);

        mvc.perform(put(base + "/connection").with(csrf()).contentType("application/json")
                        .content(input(0, 1).put("kubernetesToken", expiredInspectionJwt).toString()))
                .andExpect(status().isOk());
        mvc.perform(put(base + "/execution-credential").with(csrf()).contentType("application/json")
                        .content(executionInput(0, 2).put("token", validWorkerJwt).toString()))
                .andExpect(status().isOk());

        mvc.perform(get(base + "/connection"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.kubernetesTokenExpiresAt").value(java.time.Instant.ofEpochSecond(pastExp).toString()))
                .andExpect(jsonPath("$.kubernetesTokenExpiringSoon").value(true))
                .andExpect(jsonPath("$.worker.tokenExpiresAt").value(java.time.Instant.ofEpochSecond(futureExp).toString()))
                .andExpect(jsonPath("$.worker.tokenExpiringSoon").value(false))
                .andExpect(content().string(not(containsString(expiredInspectionJwt))))
                .andExpect(content().string(not(containsString(validWorkerJwt))));
    }
    private static String fakeJwt(long expEpochSeconds) {
        var enc = java.util.Base64.getUrlEncoder().withoutPadding();
        String header = enc.encodeToString("{\"alg\":\"RS256\"}".getBytes(StandardCharsets.UTF_8));
        String payload = enc.encodeToString(("{\"sub\":\"system:serviceaccount:fixture:sa\",\"exp\":" + expEpochSeconds + "}").getBytes(StandardCharsets.UTF_8));
        return header + "." + payload + ".sig";
    }
}
