package dev.loadpilot.integrations.k6;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.integrations.Inspection;
import dev.loadpilot.integrations.UsageParser;
import io.kubernetes.client.openapi.ApiClient;
import java.io.IOException;
import java.time.Instant;
import okhttp3.Request;

/** Reads current CPU and memory of one proven k6 Pod from the Kubernetes metrics API. */
public final class KubernetesWorkerUsage implements AutoCloseable {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final ApiClient client;

    public KubernetesWorkerUsage(ApiClient ownedClient) { client = KubernetesWorkerTransport.bound(ownedClient); }

    static String path(KubernetesWorkerLogs.PodIdentity pod) {
        return "/apis/metrics.k8s.io/v1beta1/namespaces/" + pod.namespace() + "/pods/" + pod.name();
    }

    /** State is READY, MISSING, STALE, INVALID, FORBIDDEN or UNAVAILABLE. Response bodies are never returned. */
    public Inspection.Usage read(KubernetesWorkerLogs.PodIdentity pod, Instant now) {
        var request = new Request.Builder().url(client.getBasePath() + path(pod)).get().build();
        try (var response = client.getHttpClient().newCall(request).execute()) {
            if (response.code() == 401 || response.code() == 403) return empty("FORBIDDEN");
            if (response.code() == 404) return empty("MISSING"); // Normal until the first scrape of a new Pod.
            if (response.code() != 200 || response.body() == null) return empty("UNAVAILABLE");
            JsonNode sample = JSON.readTree(response.body().string());
            if (sample == null || !pod.name().equals(sample.path("metadata").path("name").asText())) return empty("INVALID");
            return UsageParser.parse(sample, pod.namespace(), "k6", now);
        } catch (com.fasterxml.jackson.core.JsonProcessingException invalid) {
            return empty("INVALID");
        } catch (IOException unavailable) {
            return empty("UNAVAILABLE");
        }
    }

    private static Inspection.Usage empty(String state) { return new Inspection.Usage(state, null, null, null, null); }

    @Override public void close() {
        client.getHttpClient().connectionPool().evictAll();
        client.getHttpClient().dispatcher().executorService().shutdown();
    }
}
