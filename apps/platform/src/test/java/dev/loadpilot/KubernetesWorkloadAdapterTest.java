package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.workloads.KubernetesWorkloadAdapter;
import dev.loadpilot.workloads.WorkloadModels.*;
import io.kubernetes.client.openapi.ApiClient;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;

class KubernetesWorkloadAdapterTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test
    void strategicPatchTouchesOnlyReplicasAndSingleContainerCpu() throws Exception {
        String patch = KubernetesWorkloadAdapter.buildNarrowStrategicPatch("catalog", ControlledFields.coupled(3, 750));
        var root = JSON.readTree(patch);

        assertThat(root.path("spec").path("replicas").asInt()).isEqualTo(3);
        var containers = root.path("spec").path("template").path("spec").path("containers");
        assertThat(containers.size()).isEqualTo(1);
        var container = containers.get(0);
        assertThat(container.path("name").asText()).isEqualTo("catalog");
        assertThat(container.path("resources").path("requests").path("cpu").asText()).isEqualTo("750m");
        assertThat(container.path("resources").path("limits").path("cpu").asText()).isEqualTo("750m");
        // Memory, env, labels, annotations, and metadata must never appear in the narrow patch
        assertThat(patch).doesNotContain("memory");
        assertThat(patch).doesNotContain("env");
        assertThat(patch).doesNotContain("labels");
        assertThat(patch).doesNotContain("annotations");
    }

    @Test
    void inspectFailsClosedWhenClusterOrHpaLookupFails() {
        var client = new ApiClient();
        client.setBasePath("https://127.0.0.1:1");
        var adapter = new KubernetesWorkloadAdapter(client);
        assertThatThrownBy(() -> adapter.inspect(new WorkloadScope("shop", "catalog", "app")))
                .isInstanceOf(IllegalStateException.class);
    }
}
