package dev.loadpilot.integrations;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.targets.Target;
import dev.loadpilot.targets.TargetStore;
import io.kubernetes.client.custom.Quantity;
import io.kubernetes.client.openapi.ApiException;
import io.kubernetes.client.openapi.apis.AppsV1Api;
import io.kubernetes.client.openapi.apis.CoreV1Api;
import io.kubernetes.client.openapi.models.*;
import io.micrometer.core.instrument.MeterRegistry;
import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import java.io.*;
import java.math.BigDecimal;
import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.*;
import java.util.stream.Collectors;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Semaphore;
import javax.net.ssl.SSLException;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import static dev.loadpilot.integrations.Inspection.*;

@Service
public class SystemInspector {
    private record ProbeKey(UUID targetId, boolean includeProbes) {}
    private final TargetStore targets;
    private final ConnectionStore connections;
    private final EndpointPolicy policy;
    private final ObjectMapper json;
    private final ProjectStore projects;
    private final MeterRegistry meters;
    private final Semaphore capacity = new Semaphore(4);
    private final ConcurrentHashMap<ProbeKey, CompletableFuture<Inspection>> inFlight = new ConcurrentHashMap<>();

    public SystemInspector(TargetStore targets, ConnectionStore connections, EndpointPolicy policy, ObjectMapper json) {
        this(targets, connections, policy, json, null, null);
    }

    public SystemInspector(TargetStore targets, ConnectionStore connections, EndpointPolicy policy, ObjectMapper json, ProjectStore projects) {
        this(targets, connections, policy, json, projects, null);
    }

    @Autowired
    public SystemInspector(TargetStore targets, ConnectionStore connections, EndpointPolicy policy, ObjectMapper json,
                           ProjectStore projects, @Autowired(required = false) MeterRegistry meters) {
        this.targets = targets; this.connections = connections; this.policy = policy; this.json = json;
        this.projects = projects; this.meters = meters;
        if (meters != null) {
            meters.gauge("loadpilot.inspection.permits.available", capacity, Semaphore::availablePermits);
        }
    }

    private void acquireCapacity(String operation) {
        if (!capacity.tryAcquire()) {
            if (meters != null) {
                meters.counter("loadpilot.inspection.busy", "operation", operation).increment();
            }
            throw ConnectionProblem.busy();
        }
    }
    public Inspection inspect(UUID id) {
        return inspect(id,true);
    }
    /** Resource-only polling never probes the application URL or Prometheus readiness. */
    public Inspection resources(UUID id) {
        return inspect(id,false);
    }
    public record PreviewConnection(
            @NotBlank @Size(max=2048) String kubernetesUrl, @NotNull @Size(max=16384) String kubernetesCa,
            @NotBlank @Size(max=8192) @Pattern(regexp="[A-Za-z0-9._~+/=\\-]+") String kubernetesToken,
            @NotNull @Size(max=2048) String prometheusUrl, @NotNull @Size(max=16384) String prometheusCa,
            @NotNull @Size(max=8192) @Pattern(regexp="[A-Za-z0-9._~+/=\\-]*") String prometheusToken,
            boolean readOnlyAcknowledged) {
        @Override public String toString() { return "PreviewConnection[credentials=redacted]"; }
    }
    public record PreviewWorker(
            @NotBlank @Size(max=2048) String url, @NotNull @Size(max=16384) String ca,
            @NotBlank @Size(max=63) @Pattern(regexp="[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?") String namespace,
            @NotBlank @Size(max=8192) @Pattern(regexp="[A-Za-z0-9._~+/=\\-]+") String token,
            boolean scopeAcknowledged) {
        @Override public String toString() { return "PreviewWorker[credentials=redacted]"; }
    }
    public record PreviewInput(
            @Size(max=2048) String baseUrl,
            @Size(max=63) @Pattern(regexp="|[a-z0-9]([-a-z0-9]*[a-z0-9])?") String namespace,
            @Size(max=253) @Pattern(regexp="|[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*") String deployment,
            @Size(max=63) @Pattern(regexp="|[a-z0-9]([-a-z0-9]*[a-z0-9])?") String container,
            @Valid PreviewConnection connection,
            @Valid PreviewWorker worker) {
        @Override public String toString() { return "PreviewInput[credentials=redacted]"; }
    }
    public record PreviewInspection(Instant collectedAt, Check api, Check kubernetes, Check metrics, Check prometheus,
                                    WorkerCredentialVerifier.Check worker, Workload workload, List<Pod> pods) {}
    public record DiscoveredService(
            String serviceName, String namespace, int port, String portName, String scheme,
            String url, String type, Map<String, String> selector,
            @JsonInclude(JsonInclude.Include.NON_NULL) String serviceUid) {
        public DiscoveredService(
                String serviceName, String namespace, int port, String portName, String scheme,
                String url, String type, Map<String, String> selector) {
            this(serviceName, namespace, port, portName, scheme, url, type, selector, null);
        }
    }
    public record VerifiedService(
            String name, String uid, String namespace, Map<String, String> selector) {}
    public record ServiceBindingResolution(
            String status, String reasonCode, String message, boolean persisted,
            @JsonInclude(JsonInclude.Include.NON_NULL) VerifiedService verified,
            List<VerifiedService> candidates) {
        public boolean isVerified() { return "VERIFIED".equals(status) && verified != null; }
        public static ServiceBindingResolution unbound(String reasonCode, String message) {
            return new ServiceBindingResolution("UNBOUND", reasonCode, message, false, null, List.of());
        }
    }
    public record DiscoveredDeployment(String name, List<String> containers, Map<String, String> labels) {}
    public record DiscoveredMonitoring(
            String serviceName, String namespace, int port, String scheme,
            String proxyUrl, String authMode, String status, String message) {}
    public record DiscoveryResult(
            Instant collectedAt, String namespace, Check status,
            List<DiscoveredService> services, List<DiscoveredDeployment> deployments,
            Check podMetrics, List<DiscoveredMonitoring> monitoring) {
        public DiscoveryResult(Instant collectedAt, String namespace, Check status,
                               List<DiscoveredService> services, List<DiscoveredDeployment> deployments) {
            this(collectedAt, namespace, status, services, deployments, null, List.of());
        }
    }
    public record DiscoveryInput(
            @NotBlank @Size(max=63) @Pattern(regexp="[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?") String namespace,
            @NotBlank @Size(max=2048) String kubernetesUrl,
            @NotNull @Size(max=16384) String kubernetesCa,
            @NotBlank @Size(max=8192) @Pattern(regexp="[A-Za-z0-9._~+/=\\-]+") String kubernetesToken) {
        @Override public String toString() { return "DiscoveryInput[namespace=" + namespace + ", credentials=redacted]"; }
    }

    /** Read-only dry-run probe for registration preflight. Persists nothing and enforces all endpoint/TLS policies. */
    public PreviewInspection preview(PreviewInput input, WorkerCredentialVerifier verifier) {
        String baseUrl = input.baseUrl() == null ? "" : input.baseUrl().trim();
        String namespace = input.namespace() == null ? "" : input.namespace().trim();
        String deployment = input.deployment() == null ? "" : input.deployment().trim();
        String container = input.container() == null ? "" : input.container().trim();
        var conn = input.connection();
        var workerInput = input.worker();
        if (baseUrl.isEmpty() && conn == null && workerInput == null) throw ConnectionProblem.invalid();
        if (conn != null) {
            if (namespace.isEmpty() || deployment.isEmpty() || container.isEmpty()) throw ConnectionProblem.invalid();
            ConnectionStore.validateCertificate(conn.kubernetesCa());
            ConnectionStore.validateCertificate(conn.prometheusCa());
            requireRootPath(conn.kubernetesUrl());
        }
        if (workerInput != null) {
            ConnectionStore.validateCertificate(workerInput.ca());
            requireRootPath(workerInput.url());
        }
        acquireCapacity("preview");
        try {
            Check api = baseUrl.isEmpty()
                    ? check("NOT_CONFIGURED", "Enter an API base URL to probe.", "Registered API", null)
                    : probe(baseUrl, "", "", false, "Registered API");
            Kubernetes kube;
            Check prom;
            if (conn == null) {
                Check missing = check("NOT_CONFIGURED", "Read-only Kubernetes inspection was not included in this check.", "Configuration", null);
                kube = new Kubernetes(missing, missing, null, List.of());
                prom = missing;
            } else {
                Target ephemeral = new Target(null, "preview", baseUrl, "STAGING", namespace, deployment, container, null, null, 1L, Instant.now(), Instant.now(), null);
                var material = new ConnectionStore.Material(0, conn.kubernetesUrl().trim(), conn.kubernetesCa(), conn.kubernetesToken(),
                        conn.prometheusUrl().trim(), conn.prometheusCa(), conn.prometheusToken());
                kube = kubernetes(ephemeral, material);
                prom = material.prometheusUrl().isEmpty()
                        ? check("NOT_CONFIGURED", "Prometheus is not configured.", "Prometheus", null)
                        : prometheus(material, namespace, container, List.of()).state;
            }
            WorkerCredentialVerifier.Check workerCheck;
            if (workerInput == null) {
                workerCheck = new WorkerCredentialVerifier.Check(WorkerCredentialVerifier.State.NOT_CONFIGURED);
            } else {
                try {
                    URI uri = policy.validate(workerInput.url().trim(), true);
                    String origin = uri.getScheme() + "://" + uri.getRawAuthority();
                    verifier.verify(origin, workerInput.ca(), workerInput.token(), workerInput.namespace(), null);
                    workerCheck = new WorkerCredentialVerifier.Check(WorkerCredentialVerifier.State.READY);
                } catch (ConnectionProblem policyFailure) {
                    workerCheck = new WorkerCredentialVerifier.Check(WorkerCredentialVerifier.State.SCOPE_DENIED, policyFailure.getMessage());
                } catch (WorkerCredentialVerifier.Failure failure) {
                    workerCheck = new WorkerCredentialVerifier.Check(failure.state(), failure.getMessage());
                }
            }
            return new PreviewInspection(Instant.now(), api, kube.state, kube.metrics, prom, workerCheck, kube.workload, kube.pods);
        } finally { capacity.release(); }
    }
    /** Discovers core/v1 Services and apps/v1 Deployments in a project's namespace using its shared cluster connection. */
    public DiscoveryResult discoverServicesForProject(String rawNamespace) {
        String ns = ProjectStore.normalizeNamespace(rawNamespace);
        acquireCapacity("preview");
        try {
            ConnectionStore.KubernetesMaterial kube;
            try { kube = projects == null ? null : projects.readInspectionKubeForNamespace(ns); }
            catch (ConnectionProblem unavailable) {
                return new DiscoveryResult(Instant.now(), ns, failure(unavailable, "Project connection credentials"), List.of(), List.of());
            }
            if (kube == null || kube.url() == null || kube.url().isBlank() || kube.token() == null || kube.token().isBlank()) {
                return new DiscoveryResult(Instant.now(), ns,
                        check("NOT_CONFIGURED", "Connect a cluster on this project to discover services.", "Configuration", null),
                        List.of(), List.of());
            }
            return discoverInNamespace(ns, kube.url(), kube.ca(), kube.token());
        } finally { capacity.release(); }
    }
    /** Discovers core/v1 Services and apps/v1 Deployments in a saved target's namespace using its read-only connection. */
    public DiscoveryResult discoverServices(UUID targetId) {
        acquireCapacity("preview");
        try {
            Target target = targets.get(targetId);
            if (target.archivedAt() != null) throw ConnectionProblem.conflict();
            ConnectionStore.KubernetesMaterial kube;
            try { kube = connections.inspectionKubernetesMaterial(targetId); }
            catch (ConnectionProblem unavailable) {
                return new DiscoveryResult(Instant.now(), target.namespace(), failure(unavailable, "Connection credentials"), List.of(), List.of());
            }
            if (kube == null || kube.url() == null || kube.url().isBlank() || kube.token() == null || kube.token().isBlank()) {
                return new DiscoveryResult(Instant.now(), target.namespace(),
                        check("NOT_CONFIGURED", "Configure read-only Kubernetes credentials to discover services.", "Configuration", null),
                        List.of(), List.of());
            }
            return discoverInNamespace(target.namespace(), kube.url(), kube.ca(), kube.token());
        } finally { capacity.release(); }
    }
    /** Discovers core/v1 Services and apps/v1 Deployments using unsaved read-only credentials without persisting them. */
    public DiscoveryResult discoverServices(DiscoveryInput input) {
        ConnectionStore.validateCertificate(input.kubernetesCa());
        requireRootPath(input.kubernetesUrl());
        acquireCapacity("preview");
        try {
            return discoverInNamespace(input.namespace().trim(), input.kubernetesUrl().trim(), input.kubernetesCa().trim(), input.kubernetesToken().trim());
        } finally { capacity.release(); }
    }
    private DiscoveryResult discoverInNamespace(String namespace, String kubeUrl, String kubeCa, String kubeToken) {
        String source = "Kubernetes core/v1 Services";
        try (var transport = new ReadOnlyHttp(policy, kubeUrl, kubeCa, kubeToken, true)) {
            var core = new CoreV1Api(transport.api());
            V1ServiceList serviceList = core.listNamespacedService(namespace).limit(200).execute();
            List<DiscoveredService> discovered = new ArrayList<>();
            for (V1Service svc : serviceList.getItems()) {
                if (svc.getMetadata() == null || svc.getMetadata().getName() == null || svc.getSpec() == null) continue;
                String svcName = svc.getMetadata().getName();
                String svcUid = svc.getMetadata().getUid();
                String type = svc.getSpec().getType() != null ? svc.getSpec().getType() : "ClusterIP";
                if ("ExternalName".equalsIgnoreCase(type)) continue;
                Map<String, String> selector = svc.getSpec().getSelector() == null ? Map.of() : Map.copyOf(svc.getSpec().getSelector());
                List<V1ServicePort> ports = svc.getSpec().getPorts();
                if (ports == null || ports.isEmpty()) continue;
                for (V1ServicePort sp : ports) {
                    if (sp.getPort() == null || sp.getPort() <= 0) continue;
                    String protocol = sp.getProtocol() == null ? "TCP" : sp.getProtocol();
                    if (!"TCP".equalsIgnoreCase(protocol)) continue;
                    int port = sp.getPort();
                    String portName = sp.getName() == null ? "" : sp.getName();
                    boolean isHttps = port == 443 || port == 8443 || portName.toLowerCase(Locale.ROOT).contains("https");
                    String scheme = isHttps ? "https" : "http";
                    boolean omitPort = (isHttps && port == 443) || (!isHttps && port == 80);
                    String url = scheme + "://" + svcName + "." + namespace + ".svc.cluster.local" + (omitPort ? "" : ":" + port);
                    discovered.add(new DiscoveredService(svcName, namespace, port, portName, scheme, url, type, selector, svcUid));
                }
            }
            List<DiscoveredDeployment> deployments = new ArrayList<>();
            try {
                var apps = new AppsV1Api(transport.api());
                V1DeploymentList depList = apps.listNamespacedDeployment(namespace).limit(200).execute();
                for (V1Deployment dep : depList.getItems()) {
                    if (dep.getMetadata() == null || dep.getMetadata().getName() == null) continue;
                    List<String> containers = new ArrayList<>();
                    Map<String, String> labels = Map.of();
                    if (dep.getSpec() != null && dep.getSpec().getTemplate() != null) {
                        if (dep.getSpec().getTemplate().getMetadata() != null && dep.getSpec().getTemplate().getMetadata().getLabels() != null) {
                            labels = Map.copyOf(dep.getSpec().getTemplate().getMetadata().getLabels());
                        }
                        if (dep.getSpec().getTemplate().getSpec() != null && dep.getSpec().getTemplate().getSpec().getContainers() != null) {
                            for (V1Container c : dep.getSpec().getTemplate().getSpec().getContainers()) {
                                if (c.getName() != null && !c.getName().isBlank()) containers.add(c.getName());
                            }
                        }
                    }
                    deployments.add(new DiscoveredDeployment(dep.getMetadata().getName(), List.copyOf(containers), labels));
                }
            } catch (Exception ignored) {
                // Deployments list is optional helper data; service URL discovery still succeeds.
            }
            discovered.sort(Comparator.comparing(DiscoveredService::serviceName).thenComparingInt(DiscoveredService::port));
            deployments.sort(Comparator.comparing(DiscoveredDeployment::name));

            // Discover Kubernetes Metrics Server (PodMetrics) availability in this namespace.
            Check podMetrics;
            try {
                var metricsResp = transport.get(kubeUrl.replaceAll("/+$", "") + "/apis/metrics.k8s.io/v1beta1/namespaces/" + namespace + "/pods");
                podMetrics = metricsResp.status() == 200
                        ? check("READY", "Kubernetes PodMetrics API is available in " + namespace + ".", "Kubernetes PodMetrics", 200)
                        : http(metricsResp.status(), "Kubernetes PodMetrics");
            } catch (Exception metricsErr) {
                podMetrics = failure(metricsErr, "Kubernetes PodMetrics");
            }

            // Discover likely Prometheus Services in this namespace and construct safe Kubernetes Service proxy URLs.
            String kubeBase = kubeUrl.replaceAll("/+$", "");
            List<DiscoveredMonitoring> monitoring = new ArrayList<>();
            for (DiscoveredService svc : discovered) {
                String lowerName = svc.serviceName().toLowerCase(Locale.ROOT);
                String lowerPort = svc.portName().toLowerCase(Locale.ROOT);
                boolean looksLikeProm = lowerName.contains("prometheus") || lowerPort.contains("prometheus") || svc.port() == 9090;
                if (!looksLikeProm) continue;
                String targetSvc = ("https".equals(svc.scheme()) ? "https:" : "") + svc.serviceName() + ":" + svc.port();
                String proxyUrl = kubeBase + "/api/v1/namespaces/" + namespace + "/services/" + targetSvc + "/proxy";
                String promState = "DISCOVERED";
                String promMsg = "Prometheus service discovered in " + namespace + "; select shared Kubernetes auth to connect via the API proxy.";
                try {
                    var readyResp = transport.get(proxyUrl + "/-/ready");
                    if (readyResp.status() == 200) {
                        promState = "READY";
                        promMsg = "Prometheus service responded ready via Kubernetes API Service proxy.";
                    } else if (readyResp.status() == 403) {
                        promState = "FORBIDDEN";
                        promMsg = "Prometheus service found, but the inspection ServiceAccount lacks services/proxy get RBAC for " + svc.serviceName() + ":" + svc.port() + ".";
                    }
                } catch (Exception ignored) {
                    // Proxy probe is best-effort during discovery.
                }
                monitoring.add(new DiscoveredMonitoring(
                        svc.serviceName(), namespace, svc.port(), svc.scheme(),
                        proxyUrl, "SHARED_KUBERNETES", promState, promMsg));
            }

            return new DiscoveryResult(
                    Instant.now(), namespace,
                    check("READY", "Discovered " + discovered.size() + " service endpoint(s) in " + namespace + ".", source, 200),
                    List.copyOf(discovered), List.copyOf(deployments), podMetrics, List.copyOf(monitoring));
        } catch (Exception error) {
            return new DiscoveryResult(Instant.now(), namespace, failure(error, source), List.of(), List.of());
        }
    }
    private static void requireRootPath(String url) {
        try {
            URI uri = URI.create(url.trim());
            if (uri.getPath() != null && !uri.getPath().isEmpty() && !"/".equals(uri.getPath())) throw ConnectionProblem.invalid();
        } catch (IllegalArgumentException invalid) { throw ConnectionProblem.invalid(); }
    }
    private Inspection inspect(UUID id, boolean includeProbes) {
        ProbeKey key = new ProbeKey(id, includeProbes);
        CompletableFuture<Inspection> existing = inFlight.get(key);
        if (existing != null) {
            try {
                return existing.join();
            } catch (CompletionException failed) {
                if (failed.getCause() instanceof RuntimeException runtime) throw runtime;
                throw new IllegalStateException("Inspection failed.", failed.getCause());
            }
        }
        CompletableFuture<Inspection> mine = new CompletableFuture<>();
        CompletableFuture<Inspection> prior = inFlight.putIfAbsent(key, mine);
        if (prior != null) {
            try {
                return prior.join();
            } catch (CompletionException failed) {
                if (failed.getCause() instanceof RuntimeException runtime) throw runtime;
                throw new IllegalStateException("Inspection failed.", failed.getCause());
            }
        }
        try {
            acquireCapacity(includeProbes ? "status" : "resources");
        } catch (RuntimeException busy) {
            inFlight.remove(key, mine);
            mine.completeExceptionally(busy);
            throw busy;
        }
        try {
            Target target = targets.get(id);
            if (target.archivedAt() != null) throw ConnectionProblem.conflict();
            Check api = includeProbes ? probe(target.baseUrl(), "", "", false, "Registered API") : check("NOT_COLLECTED", "Application probing is not part of resource polling.", "Registered API", null);
            ConnectionStore.Material config;
            try {
                if(includeProbes) config=connections.material(id);
                else {
                    var kube=connections.inspectionKubernetesMaterial(id);
                    config=kube==null?null:new ConnectionStore.Material(kube.revision(),kube.version(),"INDEPENDENT",kube.url(),kube.ca(),kube.token(),"","","",false,false);
                }
            }
            catch (ConnectionProblem unavailable) {
                Check failed = failure(unavailable, "Connection credentials");
                Inspection result = new Inspection(id, target.revision(), connections.view(id).revision(), Instant.now(), api, failed, failed, failed, null, List.of());
                mine.complete(result);
                return result;
            }
            if (config == null) {
                Check missing = check("NOT_CONFIGURED", "Configure a connection to inspect this system.", "Configuration", null);
                Inspection result = new Inspection(id, target.revision(), 0, Instant.now(), api, missing, missing, missing, null, List.of());
                mine.complete(result);
                return result;
            }
            Check kubeUnavailable = check("CONNECTION_UNAVAILABLE", "Kubernetes inspection credential is unavailable.", "Kubernetes", null);
            var kube = config.kubernetesUnavailable() ? new Kubernetes(kubeUnavailable, kubeUnavailable, null, List.of()) : kubernetes(target, config);
            // If an inspection token just rotated in parallel while this request used the previous version,
            // re-read the active credential once and retry transparently so monitoring/runs see zero gap.
            if (!config.kubernetesUnavailable() && isAuthRejected(kube.state)) {
                ConnectionStore.Material refreshed = reloadMaterial(id, includeProbes);
                if (refreshed != null && !refreshed.kubernetesUnavailable()
                        && (refreshed.version() != config.version()
                                || !Objects.equals(refreshed.kubernetesToken(), config.kubernetesToken()))) {
                    config = refreshed;
                    kube = kubernetes(target, config);
                }
            }
            PrometheusResult promResult;
            if (!includeProbes) {
                promResult = new PrometheusResult(
                        check("NOT_COLLECTED", "Prometheus readiness is not part of resource polling.", "Prometheus", null),
                        new Telemetry("NOT_COLLECTED", Instant.now(), "Prometheus", null, null, null));
            } else if (config.prometheusUrl().isEmpty()) {
                promResult = new PrometheusResult(
                        check("NOT_CONFIGURED", "Prometheus is not configured.", "Prometheus", null),
                        new Telemetry("NOT_CONFIGURED", Instant.now(), "Prometheus", null, null, null));
            } else if (config.prometheusUnavailable()) {
                promResult = new PrometheusResult(
                        check("CONNECTION_UNAVAILABLE", "Prometheus credential is unavailable.", "Prometheus", null),
                        new Telemetry("UNAVAILABLE", Instant.now(), "Prometheus", null, null, null));
            } else {
                promResult = prometheus(config, target.namespace(), target.container(), kube.pods);
                if ("SHARED_KUBERNETES".equals(config.prometheusAuthMode()) && isAuthRejected(promResult.state)) {
                    ConnectionStore.Material refreshed = reloadMaterial(id, true);
                    if (refreshed != null && !refreshed.prometheusUnavailable()
                            && (refreshed.version() != config.version()
                                    || !Objects.equals(refreshed.prometheusToken(), config.prometheusToken()))) {
                        config = refreshed;
                        promResult = prometheus(config, target.namespace(), target.container(), kube.pods);
                    }
                }
            }
            Inspection result = new Inspection(id, target.revision(), config.revision(), Instant.now(), api, kube.state, kube.metrics, promResult.state, kube.workload, kube.pods, promResult.telemetry);
            mine.complete(result);
            return result;
        } catch (Throwable failed) {
            mine.completeExceptionally(failed);
            if (failed instanceof RuntimeException runtime) throw runtime;
            if (failed instanceof Error err) throw err;
            throw new IllegalStateException("Inspection failed.", failed);
        } finally {
            inFlight.remove(key, mine);
            capacity.release();
        }
    }
    private static boolean isAuthRejected(Check check) {
        return check != null && ("UNAUTHORIZED".equals(check.state()) || "TOKEN_EXPIRED".equals(check.state())
                || Integer.valueOf(401).equals(check.httpStatus()));
    }
    private ConnectionStore.Material reloadMaterial(UUID id, boolean includeProbes) {
        try {
            if (includeProbes) return connections.material(id);
            var kube = connections.inspectionKubernetesMaterial(id);
            return kube == null ? null : new ConnectionStore.Material(kube.revision(), kube.version(), "INDEPENDENT",
                    kube.url(), kube.ca(), kube.token(), "", "", "", false, false);
        } catch (ConnectionProblem unavailable) {
            return null;
        }
    }
    private Check probe(String url, String ca, String token, boolean tls, String source) {
        try (var transport = new ReadOnlyHttp(policy, url, ca, token, tls)) {
            var response = transport.get(url);
            return http(response.status(), source);
        } catch (Exception error) { return failure(error, source); }
    }
    private record PrometheusResult(Check state, Telemetry telemetry) {}
    private static final java.util.regex.Pattern DNS_LABEL = java.util.regex.Pattern.compile("[a-z0-9]([-a-z0-9]*[a-z0-9])?");
    private PrometheusResult prometheus(ConnectionStore.Material config, String namespace, String container, List<Pod> pods) {
        String base = config.prometheusUrl().replaceAll("/+$", "");
        Instant now = Instant.now();
        try (var transport = new ReadOnlyHttp(policy, base, config.prometheusCa(), config.prometheusToken(), true)) {
            var ready = transport.get(base + "/-/ready");
            if (ready.status() != 200) {
                return new PrometheusResult(httpWithTokenHint(ready.status(), "Prometheus readiness", config.prometheusToken()),
                        new Telemetry("UNAVAILABLE", now, "Prometheus", null, null, null));
            }
            // Probe query availability without inventing application SLO mappings.
            String query = URLEncoder.encode("up{namespace=\"" + namespace + "\"}", StandardCharsets.UTF_8);
            var result = transport.get(base + "/api/v1/query?query=" + query);
            if (result.status() != 200) {
                return new PrometheusResult(httpWithTokenHint(result.status(), "Prometheus query API", config.prometheusToken()),
                        new Telemetry("UNAVAILABLE", now, "Prometheus", null, null, null));
            }
            JsonNode data = json.readTree(result.body());
            if (!"success".equals(data.path("status").asText()) || !data.path("data").path("result").isArray()) {
                return new PrometheusResult(
                        check("INVALID_RESPONSE", "Monitoring returned an invalid query response.", "Prometheus query API", 200),
                        new Telemetry("UNAVAILABLE", now, "Prometheus", null, null, null));
            }
            Check readyCheck = check("READY", "Prometheus API is ready; disk/network charts additionally require kubelet/cAdvisor scrape series.", "Prometheus readiness/query API", 200);
            List<String> podNames = pods.stream()
                    .map(Pod::name)
                    .filter(name -> name != null && DNS_LABEL.matcher(name).matches())
                    .distinct()
                    .toList();
            if (podNames.isEmpty() || !DNS_LABEL.matcher(namespace).matches() || !DNS_LABEL.matcher(container).matches()) {
                return new PrometheusResult(readyCheck, new Telemetry("UNAVAILABLE", now, "Prometheus cAdvisor",
                        null, null, null, "UNAVAILABLE", "UNAVAILABLE",
                        "No inspected Pods matched namespace=\"" + namespace + "\", container=\"" + container + "\" to query cAdvisor series."));
            }
            String podRegex = String.join("|", podNames);
            BigDecimal diskBytes = queryScalar(transport, base,
                    "sum(container_fs_usage_bytes{namespace=\"" + namespace + "\",pod=~\"" + podRegex + "\",container=\"" + container + "\"})", now);
            BigDecimal netRx = queryScalar(transport, base,
                    "sum(rate(container_network_receive_bytes_total{namespace=\"" + namespace + "\",pod=~\"" + podRegex + "\",interface!=\"lo\"}[2m]))", now);
            BigDecimal netTx = queryScalar(transport, base,
                    "sum(rate(container_network_transmit_bytes_total{namespace=\"" + namespace + "\",pod=~\"" + podRegex + "\",interface!=\"lo\"}[2m]))", now);
            boolean anySample = diskBytes != null || netRx != null || netTx != null;
            String diskState = diskBytes != null ? "READY" : "NO_DATA";
            String netState = (netRx != null && netTx != null) ? "READY" : (netRx != null || netTx != null) ? "PARTIAL" : "NO_DATA";
            String detail = (!"READY".equals(diskState) || !"READY".equals(netState))
                    ? "Prometheus query API is Ready, but cAdvisor series are missing for namespace=\"" + namespace
                            + "\", container=\"" + container
                            + "\" (expected container_fs_usage_bytes, container_network_receive_bytes_total, container_network_transmit_bytes_total). Configure kubelet/cAdvisor scraping to populate disk/network charts."
                    : null;
            return new PrometheusResult(readyCheck, new Telemetry(
                    anySample ? "READY" : "NO_DATA",
                    Instant.now(),
                    "Prometheus cAdvisor",
                    diskBytes,
                    netRx,
                    netTx,
                    diskState,
                    netState,
                    detail));
        } catch (Exception error) {
            return new PrometheusResult(failureWithTokenHint(error, "Prometheus", config.prometheusToken()),
                    new Telemetry("UNAVAILABLE", now, "Prometheus", null, null, null));
        }
    }
    private BigDecimal queryScalar(ReadOnlyHttp transport, String base, String promql, Instant now) {
        try {
            String encoded = URLEncoder.encode(promql, StandardCharsets.UTF_8);
            var response = transport.get(base + "/api/v1/query?query=" + encoded);
            if (response.status() != 200) return null;
            JsonNode root = json.readTree(response.body());
            if (!"success".equals(root.path("status").asText())) return null;
            JsonNode results = root.path("data").path("result");
            if (!results.isArray() || results.isEmpty()) return null;
            JsonNode pair = results.get(0).path("value");
            if (!pair.isArray() || pair.size() < 2) return null;
            double sampleSeconds = pair.get(0).asDouble(Double.NaN);
            if (!Double.isFinite(sampleSeconds)) return null;
            long sampleMillis = Math.round(sampleSeconds * 1000.0);
            long nowMillis = now.toEpochMilli();
            if (sampleMillis < nowMillis - 120_000L || sampleMillis > nowMillis + 5_000L) return null;
            String raw = pair.get(1).asText("");
            if (raw.isEmpty() || raw.equalsIgnoreCase("NaN") || raw.equalsIgnoreCase("Inf") || raw.equalsIgnoreCase("+Inf") || raw.equalsIgnoreCase("-Inf")) {
                return null;
            }
            BigDecimal value = new BigDecimal(raw);
            return value.signum() < 0 ? null : value;
        } catch (Exception ignored) {
            return null;
        }
    }
    private record Kubernetes(Check state, Check metrics, Workload workload, List<Pod> pods) {}
    private Kubernetes kubernetes(Target target, ConnectionStore.Material config) {
        String source = "Kubernetes apps/v1 and core/v1";
        try (var transport = new ReadOnlyHttp(policy, config.kubernetesUrl(), config.kubernetesCa(), config.kubernetesToken(), true)) {
            var apps = new AppsV1Api(transport.api());
            V1Deployment deployment = apps.readNamespacedDeployment(target.deployment(), target.namespace()).execute();
            if (deployment.getMetadata() == null || deployment.getMetadata().getUid() == null || deployment.getSpec() == null
                    || !target.namespace().equals(deployment.getMetadata().getNamespace()) || !target.deployment().equals(deployment.getMetadata().getName()))
                throw new IllegalArgumentException();
            var sets = apps.listNamespacedReplicaSet(target.namespace()).limit(200).execute();
            var pods = new CoreV1Api(transport.api()).listNamespacedPod(target.namespace()).limit(200).execute();
            if ((sets.getMetadata() != null && sets.getMetadata().getContinue() != null && !sets.getMetadata().getContinue().isEmpty())
                    || (pods.getMetadata() != null && pods.getMetadata().getContinue() != null && !pods.getMetadata().getContinue().isEmpty())) {
                Check incomplete = check("INCOMPLETE", "Namespace exceeds the 200-object inspection limit. Narrow the inspection scope.", source, 200);
                return new Kubernetes(incomplete, incomplete, null, List.of());
            }
            String uid = deployment.getMetadata().getUid();
            Set<String> owners = new HashSet<>();
            for (V1ReplicaSet set : sets.getItems())
                if (owned(set.getMetadata(), uid, "Deployment") && target.namespace().equals(set.getMetadata().getNamespace()) && set.getMetadata().getUid() != null) owners.add(set.getMetadata().getUid());
            Map<String, JsonNode> samples = new HashMap<>();
            Check metricState;
            try {
                var result = transport.get(config.kubernetesUrl().replaceAll("/+$", "") + "/apis/metrics.k8s.io/v1beta1/namespaces/" + target.namespace() + "/pods");
                if (result.status() != 200) metricState = http(result.status(), "Kubernetes PodMetrics");
                else {
                    JsonNode metrics = json.readTree(result.body());
                    if (!metrics.path("items").isArray() || metrics.path("items").size() > 200) throw new IllegalArgumentException();
                    for (JsonNode sample : metrics.path("items")) {
                        if (!target.namespace().equals(sample.path("metadata").path("namespace").asText())) continue;
                        String name = sample.path("metadata").path("name").asText();
                        if (samples.putIfAbsent(name, sample) != null) throw new IllegalArgumentException();
                    }
                    metricState = check("READY", "Current selected-container samples.", "Kubernetes PodMetrics", 200);
                }
            } catch (Exception error) { metricState = failure(error, "Kubernetes PodMetrics"); samples.clear(); }
            List<Pod> selected = new ArrayList<>();
            for (V1Pod pod : pods.getItems()) {
                if (pod.getMetadata() == null || !target.namespace().equals(pod.getMetadata().getNamespace())
                        || owners.stream().noneMatch(owner -> owned(pod.getMetadata(), owner, "ReplicaSet"))) continue;
                if (pod.getSpec() == null) throw new IllegalArgumentException();
                V1Container container = pod.getSpec().getContainers().stream().filter(c -> target.container().equals(c.getName())).findFirst().orElse(null);
                if (container == null) continue;
                var resources = container.getResources();
                var state = pod.getStatus();
                V1ContainerStatus containerState = state == null || state.getContainerStatuses() == null ? null
                        : state.getContainerStatuses().stream().filter(c -> target.container().equals(c.getName())).findFirst().orElse(null);
                Usage usage = UsageParser.parse(samples.get(pod.getMetadata().getName()), target.namespace(), target.container(), Instant.now());
                selected.add(new Pod(pod.getMetadata().getName(), state == null ? null : state.getPhase(), containerState == null ? null : containerState.getReady(),
                        containerState == null ? null : containerState.getRestartCount(),
                        quantity(resources == null ? null : resources.getRequests(), "cpu", true), quantity(resources == null ? null : resources.getLimits(), "cpu", true),
                        quantity(resources == null ? null : resources.getRequests(), "memory", false), quantity(resources == null ? null : resources.getLimits(), "memory", false), usage));
            }
            if ("READY".equals(metricState.state()) && (selected.isEmpty() || selected.stream().anyMatch(pod -> !"READY".equals(pod.usage().state()))))
                metricState = check("INCOMPLETE", "One or more selected-container samples are missing, stale or invalid.", "Kubernetes PodMetrics", 200);
            var status = deployment.getStatus();
            Workload workload = new Workload(uid, deployment.getMetadata().getGeneration(), status == null ? null : status.getObservedGeneration(), deployment.getSpec().getReplicas(),
                    status == null ? null : status.getReadyReplicas(), status == null ? null : status.getAvailableReplicas(), status == null ? null : status.getUpdatedReplicas());
            boolean exists = deployment.getSpec().getTemplate().getSpec() != null && deployment.getSpec().getTemplate().getSpec().getContainers().stream()
                    .anyMatch(c -> target.container().equals(c.getName()));
            return new Kubernetes(check(exists ? "READY" : "CONTAINER_NOT_FOUND", exists ? "Workload inspected; readiness is shown separately." : "The registered container is absent from this Deployment.", source, 200),
                    metricState, workload, selected);
        } catch (Exception error) {
            Check failed = failureWithTokenHint(error, source, config.kubernetesToken());
            return new Kubernetes(failed, check("UNAVAILABLE", "Resource metrics need a successful Kubernetes inspection.", "Kubernetes PodMetrics", null), null, List.of());
        }
    }
    /**
     * Resolves and verifies the authorized Kubernetes Service backing a target Deployment's owned Pods.
     * Never falls back to namespace-only matching or empty-selector/ExternalName Services.
     */
    public ServiceBindingResolution resolveMonitoringService(Target target, ConnectionStore.Material config) {
        if (target == null) {
            return ServiceBindingResolution.unbound("NO_MATCHING_SERVICE", "Target is required to resolve Kubernetes Service binding.");
        }
        if (config == null || config.kubernetesUnavailable()
                || config.kubernetesUrl() == null || config.kubernetesUrl().isBlank()
                || config.kubernetesToken() == null || config.kubernetesToken().isBlank()) {
            return new ServiceBindingResolution("NOT_CONFIGURED", "KUBERNETES_NOT_CONFIGURED",
                    "Configure read-only Kubernetes inspection credentials to verify Service bindings.",
                    false, null, List.of());
        }
        ServiceCandidateLookup lookup = lookupVerifiedServiceCandidates(target, config);
        if (lookup.authRejected()) {
            ConnectionStore.Material refreshed = reloadMaterial(target.id(), true);
            if (refreshed != null && !refreshed.kubernetesUnavailable()
                    && (refreshed.version() != config.version()
                            || !Objects.equals(refreshed.kubernetesToken(), config.kubernetesToken()))) {
                lookup = lookupVerifiedServiceCandidates(target, refreshed);
            }
        }
        return evaluateBinding(target, lookup, true);
    }

    /**
     * Verifies an explicit operator Service selection (or re-verification after UID rotation) live against Kubernetes.
     */
    public VerifiedService verifyMonitoringServiceSelection(UUID targetId, String rawServiceName) {
        String serviceName = rawServiceName == null ? "" : rawServiceName.trim();
        if (serviceName.isEmpty() || !DNS_LABEL.matcher(serviceName).matches()) {
            throw new ConnectionProblem(400, "SERVICE_BINDING_INVALID",
                    "Monitoring Service name must be a valid Kubernetes DNS label.");
        }
        acquireCapacity("preview");
        try {
            Target target = targets.get(targetId);
            if (target.archivedAt() != null) throw ConnectionProblem.conflict();
            ConnectionStore.Material config = connections.material(targetId);
            if (config == null || config.kubernetesUnavailable()
                    || config.kubernetesUrl() == null || config.kubernetesUrl().isBlank()) {
                throw new ConnectionProblem(422, "KUBERNETES_NOT_CONFIGURED",
                        "Connect a Kubernetes cluster before binding a monitoring Service.");
            }
            ServiceCandidateLookup lookup = lookupVerifiedServiceCandidates(target, config);
            if (lookup.authRejected()) {
                ConnectionStore.Material refreshed = reloadMaterial(targetId, true);
                if (refreshed != null && !refreshed.kubernetesUnavailable()
                        && (refreshed.version() != config.version()
                                || !Objects.equals(refreshed.kubernetesToken(), config.kubernetesToken()))) {
                    lookup = lookupVerifiedServiceCandidates(target, refreshed);
                }
            }
            if (lookup.errorStatus() != null) {
                throw new ConnectionProblem(
                        "FORBIDDEN".equals(lookup.errorStatus()) || "UNAUTHORIZED".equals(lookup.errorStatus()) ? 403 : 422,
                        lookup.errorReasonCode(), lookup.errorMessage());
            }
            return lookup.candidates().stream()
                    .filter(c -> serviceName.equals(c.name()))
                    .findFirst()
                    .orElseThrow(() -> new ConnectionProblem(422, "SERVICE_BINDING_INVALID",
                            "Kubernetes Service '" + serviceName + "' does not have a nonempty selector matching Deployment '"
                                    + target.deployment() + "' owned Pods in namespace '" + target.namespace() + "'."));
        } finally {
            capacity.release();
        }
    }

    private record ServiceCandidateLookup(
            List<VerifiedService> candidates,
            boolean noOwnedPods,
            String errorStatus,
            String errorReasonCode,
            String errorMessage,
            boolean authRejected) {}

    private ServiceCandidateLookup lookupVerifiedServiceCandidates(Target target, ConnectionStore.Material config) {
        String ns = target.namespace();
        String depName = target.deployment();
        try (var transport = new ReadOnlyHttp(policy, config.kubernetesUrl(), config.kubernetesCa(), config.kubernetesToken(), true)) {
            var apps = new AppsV1Api(transport.api());
            var core = new CoreV1Api(transport.api());
            V1Deployment deployment = apps.readNamespacedDeployment(depName, ns).execute();
            if (deployment.getMetadata() == null || deployment.getMetadata().getUid() == null || deployment.getSpec() == null
                    || !ns.equals(deployment.getMetadata().getNamespace()) || !depName.equals(deployment.getMetadata().getName())) {
                return new ServiceCandidateLookup(List.of(), false, "UNAVAILABLE", "SERVICE_BINDING_UNAVAILABLE",
                        "Deployment metadata could not be verified for Service binding.", false);
            }
            V1ReplicaSetList sets = apps.listNamespacedReplicaSet(ns).limit(200).execute();
            V1PodList pods = core.listNamespacedPod(ns).limit(200).execute();
            V1ServiceList services = core.listNamespacedService(ns).limit(200).execute();
            if (isTruncated(sets.getMetadata()) || isTruncated(pods.getMetadata()) || isTruncated(services.getMetadata())) {
                return new ServiceCandidateLookup(List.of(), false, "UNAVAILABLE", "SERVICE_BINDING_INCOMPLETE",
                        "Namespace exceeds the 200-object inspection limit; Kubernetes Service ownership could not be verified.", false);
            }

            String depUid = deployment.getMetadata().getUid();
            Set<String> ownerReplicaSets = new HashSet<>();
            for (V1ReplicaSet set : sets.getItems()) {
                if (owned(set.getMetadata(), depUid, "Deployment")
                        && ns.equals(set.getMetadata().getNamespace())
                        && set.getMetadata().getUid() != null) {
                    ownerReplicaSets.add(set.getMetadata().getUid());
                }
            }

            Map<String, String> templateLabels = deployment.getSpec().getTemplate() != null
                    && deployment.getSpec().getTemplate().getMetadata() != null
                    && deployment.getSpec().getTemplate().getMetadata().getLabels() != null
                    ? deployment.getSpec().getTemplate().getMetadata().getLabels()
                    : Map.of();

            List<Map<String, String>> ownedPodLabels = new ArrayList<>();
            for (V1Pod pod : pods.getItems()) {
                if (pod.getMetadata() == null || !ns.equals(pod.getMetadata().getNamespace())
                        || ownerReplicaSets.stream().noneMatch(owner -> owned(pod.getMetadata(), owner, "ReplicaSet"))) {
                    continue;
                }
                if (pod.getSpec() == null || pod.getSpec().getContainers() == null
                        || pod.getSpec().getContainers().stream().noneMatch(c -> target.container().equals(c.getName()))) {
                    continue;
                }
                ownedPodLabels.add(pod.getMetadata().getLabels() == null ? Map.of() : pod.getMetadata().getLabels());
            }
            if (ownedPodLabels.isEmpty()) {
                return new ServiceCandidateLookup(List.of(), true, null, null, null, false);
            }

            List<VerifiedService> verified = new ArrayList<>();
            for (V1Service svc : services.getItems()) {
                if (svc.getMetadata() == null || svc.getSpec() == null) continue;
                String svcName = svc.getMetadata().getName();
                String svcNs = svc.getMetadata().getNamespace();
                String svcUid = svc.getMetadata().getUid();
                if (svcName == null || !DNS_LABEL.matcher(svcName).matches()) continue;
                if (svcNs != null && !ns.equals(svcNs)) continue;
                if (svcUid == null || svcUid.isBlank()) continue;
                String type = svc.getSpec().getType() == null ? "ClusterIP" : svc.getSpec().getType();
                if ("ExternalName".equalsIgnoreCase(type)) continue;
                Map<String, String> selector = svc.getSpec().getSelector();
                if (selector == null || selector.isEmpty()) continue;
                if (!selectorMatches(selector, templateLabels)) continue;
                boolean allPodsMatch = ownedPodLabels.stream().allMatch(labels -> selectorMatches(selector, labels));
                if (!allPodsMatch) continue;
                verified.add(new VerifiedService(svcName, svcUid.trim(), ns, Map.copyOf(selector)));
            }
            verified.sort(Comparator.comparing(VerifiedService::name));
            return new ServiceCandidateLookup(List.copyOf(verified), false, null, null, null, false);
        } catch (Exception error) {
            Check check = failureWithTokenHint(error, "Kubernetes core/v1 Services", config.kubernetesToken());
            boolean auth = isAuthRejected(check);
            String reasonCode = auth ? "KUBERNETES_AUTH_REJECTED"
                    : "FORBIDDEN".equals(check.state()) ? "SERVICE_BINDING_FORBIDDEN" : "SERVICE_BINDING_UNAVAILABLE";
            return new ServiceCandidateLookup(List.of(), false, check.state(), reasonCode, check.message(), auth);
        }
    }

    private static ServiceBindingResolution evaluateBinding(
            Target target, ServiceCandidateLookup lookup, boolean honorPersisted) {
        if (lookup.errorStatus() != null) {
            String mapped = ("FORBIDDEN".equals(lookup.errorStatus()) || "UNAUTHORIZED".equals(lookup.errorStatus())
                    || "TOKEN_EXPIRED".equals(lookup.errorStatus())) ? "FORBIDDEN" : "UNAVAILABLE";
            return new ServiceBindingResolution(mapped, lookup.errorReasonCode(), lookup.errorMessage(),
                    false, null, List.of());
        }
        if (lookup.noOwnedPods()) {
            return new ServiceBindingResolution("UNBOUND", "NO_OWNED_PODS",
                    "No running Pods owned by Deployment '" + target.deployment() + "' were found to verify Kubernetes Service ownership.",
                    false, null, List.of());
        }
        List<VerifiedService> candidates = lookup.candidates();
        String persistedName = honorPersisted && target.monitoringServiceName() != null && !target.monitoringServiceName().isBlank()
                ? target.monitoringServiceName().trim()
                : null;
        String persistedUid = honorPersisted && target.monitoringServiceUid() != null && !target.monitoringServiceUid().isBlank()
                ? target.monitoringServiceUid().trim()
                : null;

        if (persistedName != null) {
            VerifiedService match = candidates.stream()
                    .filter(c -> persistedName.equals(c.name()))
                    .findFirst()
                    .orElse(null);
            if (match == null) {
                return new ServiceBindingResolution("UNBOUND", "SERVICE_BINDING_MISMATCH",
                        "Persisted monitoring Service '" + persistedName + "' no longer has a nonempty selector matching Deployment '"
                                + target.deployment() + "' owned Pods in namespace '" + target.namespace() + "'. Re-verify or choose a matching Service.",
                        true, null, candidates);
            }
            if (persistedUid != null && !persistedUid.equals(match.uid())) {
                return new ServiceBindingResolution("UID_CHANGED", "SERVICE_BINDING_UID_CHANGED",
                        "Kubernetes Service '" + persistedName + "' UID changed since binding. Re-verify the monitoring Service before querying Service-scoped metrics.",
                        true, null, candidates);
            }
            return new ServiceBindingResolution("VERIFIED", "OK",
                    "Verified persisted Kubernetes Service " + target.namespace() + "/" + match.name() + ".",
                    true, match, candidates);
        }

        if (candidates.size() == 1) {
            VerifiedService only = candidates.getFirst();
            return new ServiceBindingResolution("VERIFIED", "OK",
                    "Automatically verified unambiguous Kubernetes Service " + target.namespace() + "/" + only.name() + ".",
                    false, only, candidates);
        }
        if (candidates.size() > 1) {
            String names = candidates.stream().map(VerifiedService::name).collect(Collectors.joining(", "));
            return new ServiceBindingResolution("AMBIGUOUS", "SERVICE_BINDING_AMBIGUOUS",
                    "Multiple Kubernetes Services (" + names + ") match Deployment '" + target.deployment()
                            + "' in namespace '" + target.namespace() + "'. Select one Service explicitly to enable Service-scoped metrics.",
                    false, null, candidates);
        }
        return new ServiceBindingResolution("UNBOUND", "NO_MATCHING_SERVICE",
                "No Kubernetes Service with a nonempty selector matched Deployment '" + target.deployment()
                        + "' owned Pods in namespace '" + target.namespace() + "'.",
                false, null, List.of());
    }

    private static boolean isTruncated(V1ListMeta meta) {
        return meta != null && meta.getContinue() != null && !meta.getContinue().isEmpty();
    }

    private static boolean selectorMatches(Map<String, String> selector, Map<String, String> labels) {
        if (selector == null || selector.isEmpty() || labels == null || labels.isEmpty()) return false;
        for (var entry : selector.entrySet()) {
            if (!Objects.equals(entry.getValue(), labels.get(entry.getKey()))) return false;
        }
        return true;
    }

    private boolean owned(V1ObjectMeta metadata, String uid, String kind) {
        return metadata != null && metadata.getOwnerReferences() != null && metadata.getOwnerReferences().stream()
                .anyMatch(owner -> uid.equals(owner.getUid()) && kind.equals(owner.getKind()) && Boolean.TRUE.equals(owner.getController()));
    }
    private BigDecimal quantity(Map<String, Quantity> values, String resource, boolean cpu) {
        if (values == null || values.get(resource) == null) return null;
        BigDecimal number = values.get(resource).getNumber();
        return number.signum() < 0 ? null : cpu ? number.multiply(BigDecimal.valueOf(1000)) : number;
    }
    private Check check(String state, String message, String source, Integer status) { return new Check(state, message, Instant.now(), source, status); }
    private Check http(int status, String source) {
        return check(status >= 200 && status < 300 ? "READY" : status == 401 ? "UNAUTHORIZED" : status == 403 ? "FORBIDDEN" : status == 404 ? "NOT_FOUND"
                : status >= 300 && status < 400 ? "REDIRECT_BLOCKED" : "HTTP_ERROR", "HTTP " + status + " from " + source + ".", source, status);
    }
    private Check httpWithTokenHint(int status, String source, String token) {
        if (status == 401) {
            Instant exp = JwtExpiry.extractExpiry(token);
            if (exp != null && !exp.isAfter(Instant.now())) {
                return check("TOKEN_EXPIRED",
                        "Inspection bearer token for " + source + " expired at " + exp + " UTC. Refresh the read-only inspection credential separately from the worker credential.",
                        source, 401);
            }
        }
        return http(status, source);
    }
    private Check failureWithTokenHint(Exception error, String source, String token) {
        if (error instanceof ApiException api && api.getCode() == 401) {
            return httpWithTokenHint(401, source, token);
        }
        return failure(error, source);
    }
    private Check failure(Exception error, String source) {
        if (error instanceof ConnectionProblem policy) return check(policy.code(), policy.getMessage(), source, null);
        if (error instanceof ApiException api && api.getCode() > 0) return http(api.getCode(), source);
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            if (cause instanceof ReadOnlyHttp.ResponseLimitException) return check("RESPONSE_TOO_LARGE", "Response exceeded the inspection limit.", source, null);
            if (cause instanceof SSLException) return check("TLS_ERROR", "TLS validation failed. Check the endpoint name and certificate authority.", source, null);
            if (cause instanceof InterruptedIOException) return check("TIMEOUT", "The endpoint did not respond within the inspection deadline.", source, null);
        }
        boolean io = error instanceof IOException || (error instanceof ApiException api && api.getCode() == 0 && api.getCause() instanceof IOException);
        return check(io ? "OFFLINE" : "INVALID_RESPONSE", io ? "Cannot reach this endpoint from the platform." : "The endpoint returned an invalid inspection response.", source, null);
    }
}
