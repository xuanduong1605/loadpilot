package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.fixtures.InspectionFixture;
import dev.loadpilot.integrations.*;
import dev.loadpilot.targets.Target;
import dev.loadpilot.targets.TargetStore;
import java.time.Instant;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

class ServiceDiscoveryTest {
    @Test void discoversCoreV1ServicesAndDeploymentsWithCleanInternalUrls() throws Exception {
        try (var fixture = new InspectionFixture(0, 0)) {
            var policy = new EndpointPolicy(fixture.origin(), "127.0.0.1");
            var inspector = new SystemInspector(mock(TargetStore.class), mock(ConnectionStore.class), policy, new ObjectMapper());

            var input = new SystemInspector.DiscoveryInput("fixture", fixture.origin(), fixture.ca, "fixture-readonly-token");
            var result = inspector.discoverServices(input);

            assertThat(result.status().state()).isEqualTo("READY");
            assertThat(result.namespace()).isEqualTo("fixture");
            assertThat(result.services()).extracting(SystemInspector.DiscoveredService::url)
                    .containsExactly(
                            "http://catalog-service.fixture.svc.cluster.local:8080",
                            "http://shop-gateway.fixture.svc.cluster.local",
                            "https://shop-gateway.fixture.svc.cluster.local");
            assertThat(result.services()).noneMatch(s -> s.serviceName().equals("external-db"));
            assertThat(result.deployments()).hasSize(1);
            assertThat(result.deployments().getFirst().name()).isEqualTo("fixture-api");
            assertThat(result.deployments().getFirst().containers()).containsExactly("api");
            assertThat(fixture.requests).allMatch(req -> req.startsWith("GET "));
        }
    }

    @Test void discoversServicesUsingSavedTargetReadOnlyCredentials() throws Exception {
        try (var fixture = new InspectionFixture(0, 0)) {
            var policy = new EndpointPolicy(fixture.origin(), "127.0.0.1");
            var targetId = UUID.randomUUID();
            var targets = mock(TargetStore.class);
            var connections = mock(ConnectionStore.class);
            when(targets.get(targetId)).thenReturn(new Target(
                    targetId, "fixture-api", "http://127.0.0.1:18080", "STAGING",
                    "fixture", "fixture-api", "api", null, null, 1, Instant.now(), Instant.now(), null));
            when(connections.inspectionKubernetesMaterial(targetId)).thenReturn(
                    new ConnectionStore.KubernetesMaterial(1, fixture.origin(), fixture.ca, "fixture-readonly-token"));

            var inspector = new SystemInspector(targets, connections, policy, new ObjectMapper());
            var result = inspector.discoverServices(targetId);

            assertThat(result.status().state()).isEqualTo("READY");
            assertThat(result.services()).hasSize(3);
            assertThat(result.deployments()).hasSize(1);
        }
    }

    @Test void deniesDisallowedClusterOriginAndRedactsSecrets() {
        var policy = new EndpointPolicy("https://127.0.0.1:18443", "127.0.0.1");
        var inspector = new SystemInspector(mock(TargetStore.class), mock(ConnectionStore.class), policy, new ObjectMapper());

        var input = new SystemInspector.DiscoveryInput("fixture", "https://unrelated.example.invalid", "", "secret-k8s-token");
        assertThat(input.toString()).doesNotContain("secret-k8s-token");

        var result = inspector.discoverServices(input);
        assertThat(result.status().state()).isEqualTo("DESTINATION_DENIED");
        assertThat(result.services()).isEmpty();
    }
}
