package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.fixtures.InspectionFixture;
import dev.loadpilot.integrations.*;
import dev.loadpilot.targets.TargetStore;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

class PreviewCheckTest {
    private SystemInspector inspector(EndpointPolicy policy) {
        var targets = mock(TargetStore.class);
        var connections = mock(ConnectionStore.class);
        return new SystemInspector(targets, connections, policy, new ObjectMapper());
    }

    @Test void validPreviewProbesAllConfiguredComponentsWithoutPersistence() throws Exception {
        try (var fixture = new InspectionFixture(0, 0)) {
            var policy = new EndpointPolicy(fixture.origin() + "," + fixture.apiOrigin(), "127.0.0.1");
            var targets = mock(TargetStore.class);
            var connections = mock(ConnectionStore.class);
            var inspector = new SystemInspector(targets, connections, policy, new ObjectMapper());
            var verifier = new WorkerCredentialVerifier(policy, new ObjectMapper());

            var input = new SystemInspector.PreviewInput(
                    fixture.apiOrigin() + "/health",
                    "fixture",
                    "fixture-api",
                    "api",
                    new SystemInspector.PreviewConnection(
                            fixture.origin(), fixture.ca, "fixture-readonly-token",
                            fixture.origin(), fixture.ca, "fixture-readonly-token", true),
                    null);

            var result = inspector.preview(input, verifier);
            assertThat(result.api().state()).isEqualTo("READY");
            assertThat(result.kubernetes().state()).isEqualTo("READY");
            assertThat(result.metrics().state()).isEqualTo("READY");
            assertThat(result.prometheus().state()).isEqualTo("READY");
            assertThat(result.worker().state()).isEqualTo(WorkerCredentialVerifier.State.NOT_CONFIGURED);
            assertThat(result.workload()).isNotNull();
            assertThat(result.workload().desiredReplicas()).isEqualTo(1);
            assertThat(result.pods()).hasSize(1);
            assertThat(fixture.requests).allMatch(req -> req.startsWith("GET "));
            verifyNoInteractions(targets, connections);
        }
    }

    @Test void deniedOriginIsReportedOnComponentAndNeverCrashes() throws Exception {
        try (var fixture = new InspectionFixture(0, 0)) {
            var policy = new EndpointPolicy(fixture.origin(), "127.0.0.1");
            var inspector = inspector(policy);
            var verifier = new WorkerCredentialVerifier(policy, new ObjectMapper());

            var input = new SystemInspector.PreviewInput(
                    "https://unrelated.example.invalid/health",
                    "fixture",
                    "fixture-api",
                    "api",
                    new SystemInspector.PreviewConnection(
                            fixture.origin(), fixture.ca, "fixture-readonly-token",
                            "", "", "", true),
                    new SystemInspector.PreviewWorker(
                            "https://unrelated.example.invalid", "", "loadpilot-workers", "worker-secret-token", true));

            var result = inspector.preview(input, verifier);
            assertThat(result.api().state()).isEqualTo("DESTINATION_DENIED");
            assertThat(result.kubernetes().state()).isEqualTo("READY");
            assertThat(result.prometheus().state()).isEqualTo("NOT_CONFIGURED");
            assertThat(result.worker().state()).isEqualTo(WorkerCredentialVerifier.State.SCOPE_DENIED);
            assertThat(result.worker().message()).doesNotContain("worker-secret-token");
        }
    }

    @Test void rejectsInvalidCertificatesPathsAndEmptyInputsBeforeAnyProbe() {
        var policy = new EndpointPolicy("https://127.0.0.1:18443", "127.0.0.1");
        var inspector = inspector(policy);
        var verifier = new WorkerCredentialVerifier(policy, new ObjectMapper());

        var empty = new SystemInspector.PreviewInput("", "", "", "", null, null);
        assertThatThrownBy(() -> inspector.preview(empty, verifier))
                .isInstanceOf(ConnectionProblem.class)
                .hasFieldOrPropertyWithValue("code", "CONNECTION_INVALID");

        var badCa = new SystemInspector.PreviewInput(
                "https://127.0.0.1:18443/health", "fixture", "fixture-api", "api",
                new SystemInspector.PreviewConnection(
                        "https://127.0.0.1:18443", "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
                        "fixture-readonly-token", "", "", "", true),
                null);
        assertThatThrownBy(() -> inspector.preview(badCa, verifier))
                .isInstanceOf(ConnectionProblem.class)
                .hasFieldOrPropertyWithValue("code", "CONNECTION_INVALID");

        var badPath = new SystemInspector.PreviewInput(
                "", "fixture", "fixture-api", "api",
                new SystemInspector.PreviewConnection(
                        "https://127.0.0.1:18443/api", "", "fixture-readonly-token", "", "", "", true),
                null);
        assertThatThrownBy(() -> inspector.preview(badPath, verifier))
                .isInstanceOf(ConnectionProblem.class)
                .hasFieldOrPropertyWithValue("code", "CONNECTION_INVALID");
    }

    @Test void previewDtosRedactSecretsInToString() {
        var conn = new SystemInspector.PreviewConnection(
                "https://127.0.0.1:18443", "", "secret-kube-token",
                "https://127.0.0.1:19090", "", "secret-prom-token", true);
        var worker = new SystemInspector.PreviewWorker(
                "https://127.0.0.1:18443", "", "runner", "secret-worker-token", true);
        var input = new SystemInspector.PreviewInput("http://127.0.0.1:18080", "ns", "dep", "app", conn, worker);

        assertThat(conn.toString()).doesNotContain("secret-kube-token", "secret-prom-token");
        assertThat(worker.toString()).doesNotContain("secret-worker-token");
        assertThat(input.toString()).doesNotContain("secret-kube-token", "secret-prom-token", "secret-worker-token");
    }

    @Test void previewProbesReadOnlyCredentialsBeforeSaveAttestationIsChecked() throws Exception {
        try (var fixture = new InspectionFixture(0, 0)) {
            var policy = new EndpointPolicy(fixture.origin() + "," + fixture.apiOrigin(), "127.0.0.1");
            var targets = mock(TargetStore.class);
            var connections = mock(ConnectionStore.class);
            var inspector = new SystemInspector(targets, connections, policy, new ObjectMapper());
            var verifier = new WorkerCredentialVerifier(policy, new ObjectMapper());

            var input = new SystemInspector.PreviewInput(
                    fixture.apiOrigin() + "/health",
                    "fixture",
                    "fixture-api",
                    "api",
                    new SystemInspector.PreviewConnection(
                            fixture.origin(), fixture.ca, "fixture-readonly-token",
                            "", "", "", false),
                    null);

            var result = inspector.preview(input, verifier);
            assertThat(result.api().state()).isEqualTo("READY");
            assertThat(result.kubernetes().state()).isEqualTo("READY");
            assertThat(result.metrics().state()).isEqualTo("READY");
            assertThat(fixture.requests).allMatch(req -> req.startsWith("GET "));
            verifyNoInteractions(targets, connections);
        }
    }
}
