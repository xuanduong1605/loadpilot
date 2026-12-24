package dev.loadpilot.workloads;

import dev.loadpilot.workloads.WorkloadModels.*;
import io.kubernetes.client.custom.Quantity;
import io.kubernetes.client.openapi.ApiClient;
import io.kubernetes.client.openapi.apis.AppsV1Api;
import io.kubernetes.client.openapi.apis.AutoscalingV2Api;
import io.kubernetes.client.openapi.models.V1Container;
import io.kubernetes.client.openapi.models.V1Deployment;
import java.math.BigDecimal;
import java.util.*;
import okhttp3.MediaType;
import okhttp3.Request;
import okhttp3.RequestBody;

/**
 * Narrow Kubernetes adapter implementing WorkloadPort for a single Deployment and named container.
 * Uses strategic merge patch scoped strictly to spec.replicas and the target container's CPU
 * requests/limits; never modifies memory, env, labels, annotations, or other containers.
 */
public final class KubernetesWorkloadAdapter implements WorkloadPort {
    private static final List<String> GITOPS_PREFIXES = List.of(
            "argocd.argoproj.io/",
            "kustomize.toolkit.fluxcd.io/",
            "helm.toolkit.fluxcd.io/"
    );

    private static final MediaType STRATEGIC_MERGE = MediaType.get("application/strategic-merge-patch+json");

    private final ApiClient client;
    private final AppsV1Api apps;
    private final AutoscalingV2Api autoscaling;

    public KubernetesWorkloadAdapter(ApiClient client) {
        this.client = client;
        this.apps = new AppsV1Api(client);
        this.autoscaling = new AutoscalingV2Api(client);
    }

    @Override
    public WorkloadState inspect(WorkloadScope scope) {
        try {
            V1Deployment dep = apps.readNamespacedDeployment(scope.deployment(), scope.namespace()).execute();
            if (dep == null || dep.getMetadata() == null || dep.getSpec() == null) {
                throw new IllegalStateException("Deployment metadata or spec is missing.");
            }
            var containers = dep.getSpec().getTemplate() == null || dep.getSpec().getTemplate().getSpec() == null
                    ? List.<V1Container>of()
                    : dep.getSpec().getTemplate().getSpec().getContainers();
            V1Container target = containers == null ? null : containers.stream()
                    .filter(c -> scope.container().equals(c.getName()))
                    .findFirst().orElse(null);
            if (target == null) {
                throw new IllegalStateException("Named container '" + scope.container() + "' was not found in Deployment.");
            }

            int replicas = dep.getSpec().getReplicas() == null ? 1 : dep.getSpec().getReplicas();
            var resources = target.getResources();
            int cpuReq = parseMillicores(resources == null || resources.getRequests() == null ? null : resources.getRequests().get("cpu"));
            int cpuLim = parseMillicores(resources == null || resources.getLimits() == null ? null : resources.getLimits().get("cpu"));
            String memReq = resources == null || resources.getRequests() == null || resources.getRequests().get("memory") == null
                    ? null : resources.getRequests().get("memory").toSuffixedString();
            String memLim = resources == null || resources.getLimits() == null || resources.getLimits().get("memory") == null
                    ? null : resources.getLimits().get("memory").toSuffixedString();

            var status = dep.getStatus();
            long generation = dep.getMetadata().getGeneration() == null ? 0L : dep.getMetadata().getGeneration();
            long observed = status == null || status.getObservedGeneration() == null ? 0L : status.getObservedGeneration();
            int updated = status == null || status.getUpdatedReplicas() == null ? 0 : status.getUpdatedReplicas();
            int ready = status == null || status.getReadyReplicas() == null ? 0 : status.getReadyReplicas();
            int available = status == null || status.getAvailableReplicas() == null ? 0 : status.getAvailableReplicas();

            int total = status == null || status.getReplicas() == null ? 0 : status.getReplicas();

            boolean hpaManaged = hasTargetingHpa(scope);
            List<String> gitOps = collectGitOpsMarkers(dep.getMetadata().getAnnotations(), dep.getMetadata().getLabels());
            Map<String, String> annotations = dep.getMetadata().getAnnotations() == null
                    ? Map.of() : Map.copyOf(dep.getMetadata().getAnnotations());

            ControlledFields controlled = (cpuReq > 0 && cpuLim > 0)
                    ? new ControlledFields(replicas, cpuReq, cpuLim) : null;

            return new WorkloadState(
                    dep.getMetadata().getUid(),
                    dep.getMetadata().getResourceVersion(),
                    generation,
                    observed,
                    controlled,
                    memReq,
                    memLim,
                    updated,
                    ready,
                    available,
                    total,
                    hpaManaged,
                    gitOps,
                    annotations
            );
        } catch (RuntimeException re) {
            throw re;
        } catch (Exception e) {
            throw new IllegalStateException("Kubernetes Deployment inspection failed.", e);
        }
    }

    @Override
    public PatchReceipt patchControlledFields(WorkloadScope scope, String expectedUid, ControlledFields desired) {
        desired.validateBounds();
        WorkloadState current = inspect(scope);
        if (!Objects.equals(expectedUid, current.uid())) {
            throw new IllegalStateException("Deployment UID changed before narrow patch.");
        }
        String patchJson = buildNarrowStrategicPatch(scope.container(), expectedUid, desired);
        // The generated client labels every patch as JSON Patch, which the API server rejects for this body.
        var request = new Request.Builder()
                .url(client.getBasePath() + "/apis/apps/v1/namespaces/" + scope.namespace() + "/deployments/" + scope.deployment())
                .header("Accept", "application/json")
                .patch(RequestBody.create(patchJson.getBytes(java.nio.charset.StandardCharsets.UTF_8), STRATEGIC_MERGE)).build();
        try (var response = client.getHttpClient().newCall(request).execute()) {
            if (!response.isSuccessful() || response.body() == null) throw new IllegalStateException(refusal(response.code()));
            V1Deployment patched = client.getJSON().deserialize(response.body().string(), V1Deployment.class);
            if (patched == null || patched.getMetadata() == null) {
                throw new IllegalStateException("Patched Deployment response lacked metadata.");
            }
            return new PatchReceipt(
                    patched.getMetadata().getUid(),
                    patched.getMetadata().getResourceVersion(),
                    patched.getMetadata().getGeneration() == null ? 0L : patched.getMetadata().getGeneration()
            );
        } catch (RuntimeException re) {
            throw re;
        } catch (Exception e) {
            throw new IllegalStateException("Kubernetes Deployment narrow patch failed.", e);
        }
    }

    private static String refusal(int status) {
        return switch (status) {
            case 401 -> "The cluster rejected the change token.";
            case 403 -> "The change permission does not allow this.";
            case 404 -> "The Deployment no longer exists.";
            case 409 -> "The Deployment was replaced or changed at the same time.";
            default -> "The cluster refused the change (HTTP " + status + ").";
        };
    }

    @Override public void close() {
        client.getHttpClient().connectionPool().evictAll();
        client.getHttpClient().dispatcher().executorService().shutdown();
    }

    /** The UID makes the API server refuse the patch if the Deployment was deleted and created again. */
    static String buildNarrowStrategicPatch(String containerName, String expectedUid, ControlledFields desired) {
        if (!expectedUid.matches("[A-Za-z0-9._:-]{1,128}")) throw new IllegalArgumentException("Unexpected Deployment UID.");
        return "{\"metadata\":{\"uid\":\"" + expectedUid + "\"}," + buildNarrowStrategicPatch(containerName, desired).substring(1);
    }

    /** Builds a minimal strategic merge patch touching ONLY spec.replicas and the single container's CPU. */
    public static String buildNarrowStrategicPatch(String containerName, ControlledFields desired) {
        String safeContainer = containerName.replace("\\", "\\\\").replace("\"", "\\\"");
        return """
                {"spec":{"replicas":%d,"template":{"spec":{"containers":[{"name":"%s","resources":{"requests":{"cpu":"%dm"},"limits":{"cpu":"%dm"}}}]}}}}
                """.formatted(desired.replicas(), safeContainer, desired.cpuRequestMillicores(), desired.cpuLimitMillicores()).trim();
    }

    private boolean hasTargetingHpa(WorkloadScope scope) {
        try {
            var list = autoscaling.listNamespacedHorizontalPodAutoscaler(scope.namespace()).execute();
            if (list == null || list.getItems() == null) return false;
            return list.getItems().stream().anyMatch(hpa ->
                    hpa.getSpec() != null && hpa.getSpec().getScaleTargetRef() != null
                            && "Deployment".equalsIgnoreCase(hpa.getSpec().getScaleTargetRef().getKind())
                            && scope.deployment().equals(hpa.getSpec().getScaleTargetRef().getName()));
        } catch (Exception failed) {
            // Fail closed: if HPA listing fails (RBAC, timeout, or API error), do not assume no HPA targets this Deployment.
            throw new IllegalStateException("Cannot verify HPA conflict status in namespace '" + scope.namespace() + "'.", failed);
        }
    }

    private static List<String> collectGitOpsMarkers(Map<String, String> annotations, Map<String, String> labels) {
        var found = new ArrayList<String>();
        for (Map<String, String> map : List.of(
                annotations == null ? Map.<String, String>of() : annotations,
                labels == null ? Map.<String, String>of() : labels)) {
            for (String key : map.keySet()) {
                for (String prefix : GITOPS_PREFIXES) {
                    if (key.startsWith(prefix)) found.add(key);
                }
            }
        }
        return List.copyOf(found);
    }

    private static int parseMillicores(Quantity q) {
        if (q == null || q.getNumber() == null) return 0;
        return q.getNumber().multiply(BigDecimal.valueOf(1000)).intValue();
    }
}
