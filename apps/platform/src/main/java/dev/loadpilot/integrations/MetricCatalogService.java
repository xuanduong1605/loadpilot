package dev.loadpilot.integrations;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.targets.Target;
import dev.loadpilot.targets.TargetStore;
import java.io.IOException;
import java.math.BigDecimal;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.*;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Semaphore;
import java.util.regex.Pattern;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

/**
 * Dynamically discovers available metrics and serves bounded, server-scoped historical time-series
 * queries across Kubernetes PodMetrics, Kubernetes API, Prometheus (cAdvisor + application metrics),
 * and saved k6 run evidence.
 *
 * Security invariants (B07/B08/B09/B11):
 * - All Prometheus selectors are generated strictly server-side from the target's authorized namespace,
 *   Deployment-owned Pods, and selected container; arbitrary PromQL or forged pod/label selectors are rejected.
 * - Credentials are never exposed and Prometheus administrative paths are never invoked.
 * - Equivalent concurrent polls are coalesced and cached per (targetId, targetRevision, connectionRevision,
 *   credentialVersion, scope) with strict project/target isolation and explicit eviction on disconnect/archive.
 * - Genuine zero values remain 0.0 (AVAILABLE); missing/stale/malformed data remains null with explicit status.
 */
@Service
public class MetricCatalogService {
    private static final Pattern DNS_LABEL = Pattern.compile("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$");
    private static final Pattern PROM_METRIC_NAME = Pattern.compile("^[a-zA-Z_:][a-zA-Z0-9_:]{0,127}$");
    private static final double BYTES_PER_MIB = 1048576.0;
    private static final double BYTES_PER_KIB = 1024.0;
    private static final int MAX_DISCOVERED_APP_METRICS = 50;
    private static final int MAX_SERIES_SCAN_LIMIT = 500;
    private static final int MAX_RANGE_POINTS = 250;
    private static final int MAX_CACHE_ENTRIES = 512;
    private static final long CATALOG_CACHE_TTL_MS = 10_000L;
    private static final long SERIES_CACHE_TTL_MS = 15_000L;
    private static final long FRESHNESS_BOUND_MS = 120_000L;

    private static final Set<String> EXCLUDED_APP_METRICS = Set.of(
            "up", "scrape_duration_seconds", "scrape_samples_scraped",
            "scrape_samples_post_metric_relabeling", "scrape_series_added",
            "container_fs_usage_bytes", "container_network_receive_bytes_total",
            "container_network_transmit_bytes_total", "container_cpu_usage_seconds_total",
            "container_memory_working_set_bytes", "container_memory_usage_bytes",
            "container_cpu_cfs_throttled_seconds_total", "container_cpu_cfs_periods_total");

    private static final Map<String, RangeSpec> ALLOWED_RANGES = Map.of(
            "15m", new RangeSpec(Duration.ofMinutes(15), 15),
            "1h", new RangeSpec(Duration.ofHours(1), 60),
            "6h", new RangeSpec(Duration.ofHours(6), 300),
            "24h", new RangeSpec(Duration.ofHours(24), 900));

    private record RangeSpec(Duration duration, int stepSeconds) {}

    public record SourceStatus(
            String id,
            String name,
            String status,
            String reason,
            @JsonInclude(JsonInclude.Include.NON_NULL) Instant lastSampleAt,
            @JsonInclude(JsonInclude.Include.NON_NULL) String enableGuidance) {}

    public record CatalogMetric(
            String id,
            String name,
            String displayName,
            String category,
            String source,
            String sourceLabel,
            String metricType,
            String unit,
            String scope,
            String scopeDetail,
            Double latestValue,
            @JsonInclude(JsonInclude.Include.NON_NULL) Instant lastSampleAt,
            String status,
            @JsonInclude(JsonInclude.Include.NON_NULL) String statusReason,
            @JsonInclude(JsonInclude.Include.NON_NULL) String enableGuidance,
            boolean queryableHistory) {}

    public record MetricCatalog(
            UUID targetId,
            String namespace,
            String deployment,
            String container,
            @JsonInclude(JsonInclude.Include.NON_NULL) String selectedPod,
            Instant collectedAt,
            long connectionRevision,
            long credentialVersion,
            List<String> pods,
            List<SourceStatus> sources,
            List<CatalogMetric> metrics,
            boolean truncated,
            List<String> warnings) {}

    public record SeriesPoint(Instant timestamp, Double value) {}

    public record SeriesResponse(
            UUID targetId,
            String metricId,
            String metricName,
            String displayName,
            String unit,
            String source,
            String sourceLabel,
            String scope,
            String scopeDetail,
            String range,
            int stepSeconds,
            Instant start,
            Instant end,
            Instant collectedAt,
            String status,
            @JsonInclude(JsonInclude.Include.NON_NULL) String statusReason,
            boolean truncated,
            List<String> warnings,
            List<SeriesPoint> points) {}

    private record CatalogCacheKey(UUID targetId, long targetRev, long connRev, long credVer, String pod) {}
    private record SeriesCacheKey(UUID targetId, long targetRev, long connRev, long credVer, String metricId, String range, String pod) {}
    private record Cached<T>(T value, Instant expiresAt, String namespace) {}

    private record PromMetadata(String type, String help, String unit) {}
    private record ScalarSample(Double value, Instant timestamp, String status, String reason, List<String> warnings) {}
    private record K6EvidenceSnapshot(Double p95Ms, Double throughputRps, Double errorRatePct, Instant collectedAt, UUID runId) {}

    private final TargetStore targets;
    private final ConnectionStore connections;
    private final SystemInspector inspector;
    private final EndpointPolicy policy;
    private final ObjectMapper json;
    private final JdbcTemplate database;
    private final Clock clock;
    private final Semaphore capacity = new Semaphore(6);

    private final ConcurrentHashMap<CatalogCacheKey, Cached<MetricCatalog>> catalogCache = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<CatalogCacheKey, CompletableFuture<MetricCatalog>> catalogInFlight = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<SeriesCacheKey, Cached<SeriesResponse>> seriesCache = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<SeriesCacheKey, CompletableFuture<SeriesResponse>> seriesInFlight = new ConcurrentHashMap<>();

    @Autowired
    public MetricCatalogService(
            TargetStore targets,
            ConnectionStore connections,
            SystemInspector inspector,
            EndpointPolicy policy,
            ObjectMapper json,
            JdbcTemplate database) {
        this(targets, connections, inspector, policy, json, database, Clock.systemUTC());
    }

    public MetricCatalogService(
            TargetStore targets,
            ConnectionStore connections,
            SystemInspector inspector,
            EndpointPolicy policy,
            ObjectMapper json,
            JdbcTemplate database,
            Clock clock) {
        this.targets = targets;
        this.connections = connections;
        this.inspector = inspector;
        this.policy = policy;
        this.json = json;
        this.database = database;
        this.clock = clock;
    }

    public void evictTarget(UUID targetId) {
        if (targetId == null) return;
        catalogCache.keySet().removeIf(k -> targetId.equals(k.targetId()));
        seriesCache.keySet().removeIf(k -> targetId.equals(k.targetId()));
    }

    public void evictNamespace(String namespace) {
        if (namespace == null || namespace.isBlank()) return;
        String ns = namespace.trim().toLowerCase(Locale.ROOT);
        catalogCache.entrySet().removeIf(e -> ns.equals(e.getValue().namespace()));
        seriesCache.entrySet().removeIf(e -> ns.equals(e.getValue().namespace()));
    }

    public MetricCatalog catalog(UUID targetId, String rawPodFilter, boolean forceRefresh) {
        Target target = targets.get(targetId);
        if (target.archivedAt() != null) throw ConnectionProblem.conflict();
        String podFilter = normalizePodFilter(rawPodFilter);
        ConnectionStore.Material config = safeMaterial(targetId);
        long connRev = config == null ? 0L : config.revision();
        long credVer = config == null ? 0L : config.version();
        var cacheKey = new CatalogCacheKey(targetId, target.revision(), connRev, credVer, podFilter == null ? "" : podFilter);

        Instant now = clock.instant();
        if (!forceRefresh) {
            Cached<MetricCatalog> cached = catalogCache.get(cacheKey);
            if (cached != null && cached.expiresAt().isAfter(now)) {
                return cached.value();
            }
        }

        CompletableFuture<MetricCatalog> existing = catalogInFlight.get(cacheKey);
        if (existing != null) return join(existing);

        CompletableFuture<MetricCatalog> mine = new CompletableFuture<>();
        CompletableFuture<MetricCatalog> prior = catalogInFlight.putIfAbsent(cacheKey, mine);
        if (prior != null) return join(prior);

        try {
            if (!capacity.tryAcquire()) throw ConnectionProblem.busy();
            try {
                MetricCatalog built = buildCatalog(target, config, podFilter);
                pruneIfNeeded(catalogCache);
                catalogCache.put(cacheKey, new Cached<>(built, clock.instant().plusMillis(CATALOG_CACHE_TTL_MS), target.namespace()));
                mine.complete(built);
                return built;
            } finally {
                capacity.release();
            }
        } catch (Throwable failed) {
            mine.completeExceptionally(failed);
            if (failed instanceof RuntimeException runtime) throw runtime;
            if (failed instanceof Error error) throw error;
            throw new IllegalStateException("Metric catalog collection failed.", failed);
        } finally {
            catalogInFlight.remove(cacheKey, mine);
        }
    }

    public SeriesResponse querySeries(UUID targetId, String metricId, String rawRange, String rawPodFilter) {
        Target target = targets.get(targetId);
        if (target.archivedAt() != null) throw ConnectionProblem.conflict();
        String normalizedRange = rawRange == null || rawRange.isBlank() ? "15m" : rawRange.trim().toLowerCase(Locale.ROOT);
        RangeSpec range = ALLOWED_RANGES.get(normalizedRange);
        if (range == null) {
            throw new ConnectionProblem(400, "INVALID_METRIC_QUERY",
                    "Supported time ranges are 15m, 1h, 6h, and 24h.");
        }
        String validatedMetricId = validateMetricId(metricId);
        String podFilter = normalizePodFilter(rawPodFilter);

        ConnectionStore.Material config = safeMaterial(targetId);
        long connRev = config == null ? 0L : config.revision();
        long credVer = config == null ? 0L : config.version();
        var cacheKey = new SeriesCacheKey(targetId, target.revision(), connRev, credVer,
                validatedMetricId, normalizedRange, podFilter == null ? "" : podFilter);

        Instant now = clock.instant();
        Cached<SeriesResponse> cached = seriesCache.get(cacheKey);
        if (cached != null && cached.expiresAt().isAfter(now)) {
            return cached.value();
        }

        CompletableFuture<SeriesResponse> existing = seriesInFlight.get(cacheKey);
        if (existing != null) return join(existing);

        CompletableFuture<SeriesResponse> mine = new CompletableFuture<>();
        CompletableFuture<SeriesResponse> prior = seriesInFlight.putIfAbsent(cacheKey, mine);
        if (prior != null) return join(prior);

        try {
            if (!capacity.tryAcquire()) throw ConnectionProblem.busy();
            try {
                SeriesResponse result = executeSeriesQuery(target, config, validatedMetricId, normalizedRange, range, podFilter);
                pruneIfNeeded(seriesCache);
                seriesCache.put(cacheKey, new Cached<>(result, clock.instant().plusMillis(SERIES_CACHE_TTL_MS), target.namespace()));
                mine.complete(result);
                return result;
            } finally {
                capacity.release();
            }
        } catch (Throwable failed) {
            mine.completeExceptionally(failed);
            if (failed instanceof RuntimeException runtime) throw runtime;
            if (failed instanceof Error error) throw error;
            throw new IllegalStateException("Metric query failed.", failed);
        } finally {
            seriesInFlight.remove(cacheKey, mine);
        }
    }

    private MetricCatalog buildCatalog(Target target, ConnectionStore.Material config, String podFilter) {
        Instant now = clock.instant();
        List<SourceStatus> sources = new ArrayList<>();
        List<CatalogMetric> metrics = new ArrayList<>();
        List<String> warnings = new ArrayList<>();
        boolean truncated = false;

        if (config == null) {
            sources.add(new SourceStatus("kubernetes_api", "Kubernetes API", "NOT_CONFIGURED",
                    "Connect a Kubernetes cluster on this project or service to discover metrics.", null,
                    "Use Connect cluster on the Projects page to authorize read-only inspection."));
            sources.add(new SourceStatus("pod_metrics", "Kubernetes PodMetrics", "NOT_CONFIGURED",
                    "Requires a connected Kubernetes cluster.", null,
                    "Install Metrics Server and grant read-only metrics.k8s.io/pods access."));
            sources.add(new SourceStatus("prometheus", "Prometheus", "NOT_CONFIGURED",
                    "Prometheus is not configured.", null,
                    "Add a Prometheus endpoint or enable shared Kubernetes Service proxy mode in connection settings."));
            addK6Metrics(target, sources, metrics);
            return new MetricCatalog(target.id(), target.namespace(), target.deployment(), target.container(),
                    podFilter, now, 0L, 0L, List.of(), List.copyOf(sources), List.copyOf(metrics), false, List.of());
        }

        Inspection inspection = inspector.resources(target.id());
        List<Inspection.Pod> allPods = inspection.pods() == null ? List.of() : inspection.pods();
        List<String> ownedPodNames = allPods.stream()
                .map(Inspection.Pod::name)
                .filter(name -> name != null && DNS_LABEL.matcher(name).matches())
                .distinct()
                .sorted()
                .toList();

        if (podFilter != null && !ownedPodNames.contains(podFilter)) {
            throw new ConnectionProblem(403, "SCOPE_DENIED",
                    "Selected Pod is not owned by this service's authorized Deployment.");
        }

        List<Inspection.Pod> scopedPods = podFilter == null
                ? allPods
                : allPods.stream().filter(p -> podFilter.equals(p.name())).toList();
        List<String> scopedPodNames = podFilter == null ? ownedPodNames : List.of(podFilter);

        String containerScopeDetail = podFilter != null
                ? target.namespace() + "/" + podFilter + "/" + target.container()
                : target.namespace() + "/" + target.deployment() + " (" + target.container() + ")";

        // 1. Kubernetes API workload & pod metrics
        String kubeState = inspection.kubernetes() == null ? "UNAVAILABLE" : inspection.kubernetes().state();
        String kubeCatalogStatus = mapCheckToCatalogStatus(kubeState);
        String kubeReason = inspection.kubernetes() == null ? "Kubernetes API unavailable." : inspection.kubernetes().message();
        sources.add(new SourceStatus("kubernetes_api", "Kubernetes API", kubeCatalogStatus, kubeReason,
                "AVAILABLE".equals(kubeCatalogStatus) ? inspection.collectedAt() : null,
                "AVAILABLE".equals(kubeCatalogStatus) ? null : "Verify Kubernetes API connectivity and read-only RBAC for Deployments, ReplicaSets, and Pods."));

        var workload = inspection.workload();
        metrics.add(new CatalogMetric(
                "k8s:ready_replicas", "kube_deployment_status_replicas_ready", "Ready replicas",
                "CLUSTER", "KUBERNETES_API", "Kubernetes API", "GAUGE", "pods",
                "DEPLOYMENT", target.namespace() + "/" + target.deployment(),
                "AVAILABLE".equals(kubeCatalogStatus) && workload != null && workload.readyReplicas() != null
                        ? workload.readyReplicas().doubleValue() : null,
                "AVAILABLE".equals(kubeCatalogStatus) ? inspection.collectedAt() : null,
                "AVAILABLE".equals(kubeCatalogStatus) && workload != null && workload.readyReplicas() != null ? "AVAILABLE" : kubeCatalogStatus,
                "AVAILABLE".equals(kubeCatalogStatus) ? null : kubeReason,
                "AVAILABLE".equals(kubeCatalogStatus) ? null : "Check Kubernetes API read access to apps/v1 Deployments.",
                false));
        metrics.add(new CatalogMetric(
                "k8s:desired_replicas", "kube_deployment_spec_replicas", "Desired replicas",
                "CLUSTER", "KUBERNETES_API", "Kubernetes API", "GAUGE", "pods",
                "DEPLOYMENT", target.namespace() + "/" + target.deployment(),
                "AVAILABLE".equals(kubeCatalogStatus) && workload != null && workload.desiredReplicas() != null
                        ? workload.desiredReplicas().doubleValue() : null,
                "AVAILABLE".equals(kubeCatalogStatus) ? inspection.collectedAt() : null,
                "AVAILABLE".equals(kubeCatalogStatus) && workload != null && workload.desiredReplicas() != null ? "AVAILABLE" : kubeCatalogStatus,
                "AVAILABLE".equals(kubeCatalogStatus) ? null : kubeReason,
                null, false));
        metrics.add(new CatalogMetric(
                "k8s:ready_pods", "kube_pod_status_ready", "Ready pods",
                "POD", "KUBERNETES_API", "Kubernetes API", "GAUGE", "pods",
                podFilter != null ? "POD" : "DEPLOYMENT", podFilter != null ? target.namespace() + "/" + podFilter : target.namespace() + "/" + target.deployment(),
                "AVAILABLE".equals(kubeCatalogStatus)
                        ? (double) scopedPods.stream().filter(p -> Boolean.TRUE.equals(p.ready())).count() : null,
                "AVAILABLE".equals(kubeCatalogStatus) ? inspection.collectedAt() : null,
                kubeCatalogStatus,
                "AVAILABLE".equals(kubeCatalogStatus) ? null : kubeReason,
                null, false));
        Double restartTotal = null;
        if ("AVAILABLE".equals(kubeCatalogStatus) && !scopedPods.isEmpty()
                && scopedPods.stream().allMatch(p -> p.restarts() != null && p.restarts() >= 0)) {
            restartTotal = scopedPods.stream().mapToDouble(p -> p.restarts()).sum();
        }
        metrics.add(new CatalogMetric(
                "k8s:pod_restarts", "kube_pod_container_status_restarts_total", "Container restarts",
                "POD", "KUBERNETES_API", "Kubernetes API", "COUNTER", "restarts",
                "CONTAINER", containerScopeDetail,
                restartTotal,
                restartTotal != null ? inspection.collectedAt() : null,
                restartTotal != null ? "AVAILABLE" : ("AVAILABLE".equals(kubeCatalogStatus) ? "NO_DATA" : kubeCatalogStatus),
                restartTotal != null ? null : ("AVAILABLE".equals(kubeCatalogStatus) ? "No owned Pods found for this Deployment." : kubeReason),
                null, false));

        // 2. Kubernetes PodMetrics (selected container CPU & Memory)
        String metricsState = inspection.metrics() == null ? "UNAVAILABLE" : inspection.metrics().state();
        Double cpuSum = null;
        Double memMiBSum = null;
        Instant oldestSample = null;
        String podMetricsStatus = mapCheckToCatalogStatus(metricsState);
        String podMetricsReason = inspection.metrics() == null ? "PodMetrics unavailable." : inspection.metrics().message();
        boolean anyStale = false;
        boolean anyMissing = false;
        boolean anyInvalid = false;

        if ("AVAILABLE".equals(kubeCatalogStatus) && !scopedPods.isEmpty()) {
            BigDecimal cpuAcc = BigDecimal.ZERO;
            BigDecimal memAcc = BigDecimal.ZERO;
            boolean allGood = true;
            for (var pod : scopedPods) {
                var usage = pod.usage();
                if (usage == null || "MISSING".equals(usage.state())) {
                    anyMissing = true;
                    allGood = false;
                } else if ("STALE".equals(usage.state())
                        || (usage.timestamp() != null && usage.timestamp().isBefore(now.minusMillis(FRESHNESS_BOUND_MS)))) {
                    anyStale = true;
                    allGood = false;
                    if (usage.timestamp() != null && (oldestSample == null || usage.timestamp().isBefore(oldestSample))) {
                        oldestSample = usage.timestamp();
                    }
                } else if (!"READY".equals(usage.state()) || usage.cpuMillicores() == null || usage.memoryBytes() == null
                        || usage.cpuMillicores().signum() < 0 || usage.memoryBytes().signum() < 0) {
                    anyInvalid = true;
                    allGood = false;
                } else {
                    cpuAcc = cpuAcc.add(usage.cpuMillicores());
                    memAcc = memAcc.add(usage.memoryBytes());
                    if (usage.timestamp() != null && (oldestSample == null || usage.timestamp().isBefore(oldestSample))) {
                        oldestSample = usage.timestamp();
                    }
                }
            }
            if (allGood) {
                cpuSum = cpuAcc.doubleValue();
                memMiBSum = memAcc.doubleValue() / BYTES_PER_MIB;
                podMetricsStatus = "AVAILABLE";
                podMetricsReason = null;
            } else if ("AVAILABLE".equals(podMetricsStatus) || "NO_DATA".equals(podMetricsStatus)) {
                podMetricsStatus = anyInvalid ? "INVALID_RESPONSE" : anyStale ? "STALE" : "NO_DATA";
                podMetricsReason = anyInvalid
                        ? "One or more PodMetrics samples were malformed or negative."
                        : anyStale ? "PodMetrics samples are older than 120 seconds."
                        : "Waiting for Metrics Server to publish container CPU and memory samples.";
            }
        } else if ("AVAILABLE".equals(kubeCatalogStatus) && scopedPods.isEmpty()) {
            podMetricsStatus = "NO_DATA";
            podMetricsReason = "No running Pods matched this Deployment and container.";
        }

        String podMetricsGuidance = "AVAILABLE".equals(podMetricsStatus) ? null
                : "Ensure Kubernetes Metrics Server is running and the inspection ServiceAccount has metrics.k8s.io/pods get/list permissions.";
        sources.add(new SourceStatus("pod_metrics", "Kubernetes PodMetrics", podMetricsStatus,
                podMetricsReason != null ? podMetricsReason : "Current selected-container CPU and memory samples.",
                oldestSample, podMetricsGuidance));

        boolean promConfigured = !config.prometheusUrl().isBlank() && !config.prometheusUnavailable();
        metrics.add(new CatalogMetric(
                "k8s:cpu_usage_millicores", "container_cpu_usage_millicores", "CPU usage",
                "CONTAINER", "KUBERNETES_POD_METRICS", "Kubernetes PodMetrics", "GAUGE", "mCPU",
                "CONTAINER", containerScopeDetail,
                cpuSum, oldestSample, podMetricsStatus, podMetricsReason, podMetricsGuidance, true));
        metrics.add(new CatalogMetric(
                "k8s:memory_working_set_mib", "container_memory_working_set_mib", "Memory usage",
                "CONTAINER", "KUBERNETES_POD_METRICS", "Kubernetes PodMetrics", "GAUGE", "MiB",
                "CONTAINER", containerScopeDetail,
                memMiBSum, oldestSample, podMetricsStatus, podMetricsReason, podMetricsGuidance, true));

        // 3 & 4. Prometheus (cAdvisor disk/network + dynamically discovered application metrics)
        if (config.prometheusUrl().isBlank()) {
            String msg = "Prometheus is not configured for this connection.";
            String guide = "Add a Prometheus URL (or use shared Kubernetes Service proxy mode) in project or service connection settings to discover disk, network, and application metrics.";
            sources.add(new SourceStatus("prometheus", "Prometheus", "NOT_CONFIGURED", msg, null, guide));
            addMissingCadvisorMetrics(metrics, containerScopeDetail, target.namespace(), "NOT_CONFIGURED", msg, guide);
        } else if (config.prometheusUnavailable()) {
            String msg = "Prometheus credential could not be decrypted.";
            String guide = "Re-save the Prometheus credential in connection settings.";
            sources.add(new SourceStatus("prometheus", "Prometheus", "UNAVAILABLE", msg, null, guide));
            addMissingCadvisorMetrics(metrics, containerScopeDetail, target.namespace(), "UNAVAILABLE", msg, guide);
        } else if (scopedPodNames.isEmpty()) {
            String msg = "No inspected Pods matched this Deployment to scope Prometheus queries.";
            String guide = "Verify Kubernetes inspection is Ready and at least one Pod is running.";
            sources.add(new SourceStatus("prometheus", "Prometheus", "NO_DATA", msg, null, guide));
            addMissingCadvisorMetrics(metrics, containerScopeDetail, target.namespace(), "NO_DATA", msg, guide);
        } else {
            PromDiscoveryOutcome prom = discoverPrometheusMetrics(config, target, scopedPodNames, podFilter, containerScopeDetail, now);
            if ("SHARED_KUBERNETES".equals(config.prometheusAuthMode()) && isAuthRejectedStatus(prom.sourceStatus().status())) {
                ConnectionStore.Material refreshed = reloadMaterial(target.id());
                if (hasRotatedSharedCredential(config, refreshed)) {
                    config = refreshed;
                    prom = discoverPrometheusMetrics(config, target, scopedPodNames, podFilter, containerScopeDetail, now);
                }
            }
            sources.add(prom.sourceStatus());
            metrics.addAll(prom.metrics());
            warnings.addAll(prom.warnings());
            truncated = prom.truncated();
        }

        // 5. k6 Load test results
        addK6Metrics(target, sources, metrics);

        return new MetricCatalog(
                target.id(), target.namespace(), target.deployment(), target.container(),
                podFilter, now, config.revision(), config.version(),
                ownedPodNames, List.copyOf(sources), List.copyOf(metrics),
                truncated, List.copyOf(warnings));
    }

    private record PromDiscoveryOutcome(
            SourceStatus sourceStatus,
            List<CatalogMetric> metrics,
            boolean truncated,
            List<String> warnings) {}

    private PromDiscoveryOutcome discoverPrometheusMetrics(
            ConnectionStore.Material config,
            Target target,
            List<String> scopedPodNames,
            String podFilter,
            String containerScopeDetail,
            Instant now) {
        String base = sanitizePrometheusBase(config.prometheusUrl());
        List<CatalogMetric> metrics = new ArrayList<>();
        List<String> warnings = new ArrayList<>();
        boolean truncated = false;
        String podRegex = String.join("|", scopedPodNames);
        String ns = target.namespace();
        String container = target.container();
        String podScopeDetail = podFilter != null
                ? "Pod-level (" + ns + "/" + podFilter + ")"
                : "Pod-level network across owned Pods in " + ns + "/" + target.deployment();

        try (var transport = new ReadOnlyHttp(policy, base, config.prometheusCa(), config.prometheusToken(), true)) {
            var ready = transport.get(base + "/-/ready");
            if (ready.status() != 200) {
                String status = mapHttpStatus(ready.status(), config.prometheusToken());
                String reason = httpReason(ready.status(), "Prometheus", config.prometheusToken());
                String guide = ready.status() == 401 || ready.status() == 403
                        ? "Refresh the Prometheus bearer token (or enable shared Kubernetes Service proxy auth) in connection settings."
                        : "Verify the Prometheus endpoint is reachable and healthy.";
                addMissingCadvisorMetrics(metrics, containerScopeDetail, podScopeDetail, status, reason, guide);
                return new PromDiscoveryOutcome(new SourceStatus("prometheus", "Prometheus", status, reason, null, guide), metrics, false, warnings);
            }

            // 3. cAdvisor disk & network metrics
            ScalarSample disk = queryInstantScalar(transport, base,
                    "sum(container_fs_usage_bytes{namespace=\"" + ns + "\",pod=~\"" + podRegex + "\",container=\"" + container + "\"})", now);
            ScalarSample netRx = queryInstantScalar(transport, base,
                    "sum(rate(container_network_receive_bytes_total{namespace=\"" + ns + "\",pod=~\"" + podRegex + "\",interface!=\"lo\"}[2m]))", now);
            ScalarSample netTx = queryInstantScalar(transport, base,
                    "sum(rate(container_network_transmit_bytes_total{namespace=\"" + ns + "\",pod=~\"" + podRegex + "\",interface!=\"lo\"}[2m]))", now);
            collectWarnings(warnings, disk.warnings());
            collectWarnings(warnings, netRx.warnings());
            collectWarnings(warnings, netTx.warnings());

            String cadvisorGuide = "Enable kubelet/cAdvisor scraping in Prometheus (series container_fs_usage_bytes, container_network_receive_bytes_total, container_network_transmit_bytes_total).";
            metrics.add(new CatalogMetric(
                    "prom:container_fs_usage_bytes", "container_fs_usage_bytes", "Disk usage",
                    "CONTAINER", "PROMETHEUS_CADVISOR", "Prometheus (cAdvisor)", "GAUGE", "MiB",
                    "CONTAINER", containerScopeDetail,
                    disk.value() == null ? null : disk.value() / BYTES_PER_MIB,
                    disk.timestamp(), disk.status(),
                    "AVAILABLE".equals(disk.status()) ? null : Objects.requireNonNullElse(disk.reason(), "No cAdvisor filesystem usage series found for this container."),
                    "AVAILABLE".equals(disk.status()) ? null : cadvisorGuide,
                    true));
            metrics.add(new CatalogMetric(
                    "prom:container_network_receive_bytes_total", "container_network_receive_bytes_total", "Network receive rate",
                    "POD", "PROMETHEUS_CADVISOR", "Prometheus (cAdvisor)", "COUNTER", "KiB/s",
                    "POD", podScopeDetail,
                    netRx.value() == null ? null : netRx.value() / BYTES_PER_KIB,
                    netRx.timestamp(), netRx.status(),
                    "AVAILABLE".equals(netRx.status()) ? null : Objects.requireNonNullElse(netRx.reason(), "No cAdvisor network receive series found for these Pods."),
                    "AVAILABLE".equals(netRx.status()) ? null : cadvisorGuide,
                    true));
            metrics.add(new CatalogMetric(
                    "prom:container_network_transmit_bytes_total", "container_network_transmit_bytes_total", "Network transmit rate",
                    "POD", "PROMETHEUS_CADVISOR", "Prometheus (cAdvisor)", "COUNTER", "KiB/s",
                    "POD", podScopeDetail,
                    netTx.value() == null ? null : netTx.value() / BYTES_PER_KIB,
                    netTx.timestamp(), netTx.status(),
                    "AVAILABLE".equals(netTx.status()) ? null : Objects.requireNonNullElse(netTx.reason(), "No cAdvisor network transmit series found for these Pods."),
                    "AVAILABLE".equals(netTx.status()) ? null : cadvisorGuide,
                    true));

            // 4. Discover application metrics strictly within authorized {namespace, owned pods}
            String matcher = "{namespace=\"" + ns + "\",pod=~\"" + podRegex + "\"}";
            long endSec = now.getEpochSecond();
            long startSec = now.minus(Duration.ofMinutes(15)).getEpochSecond();
            String seriesUrl = base + "/api/v1/series?match[]=" + urlEncode(matcher)
                    + "&start=" + startSec + "&end=" + endSec + "&limit=" + (MAX_SERIES_SCAN_LIMIT + 1);
            var seriesResp = transport.get(seriesUrl);

            Set<String> rawMetricNames = new TreeSet<>();
            if (seriesResp.status() == 200) {
                JsonNode root = json.readTree(seriesResp.body());
                collectJsonWarnings(warnings, root.path("warnings"));
                if ("success".equals(root.path("status").asText()) && root.path("data").isArray()) {
                    JsonNode arr = root.path("data");
                    if (arr.size() > MAX_SERIES_SCAN_LIMIT) {
                        truncated = true;
                        warnings.add("Prometheus series discovery exceeded " + MAX_SERIES_SCAN_LIMIT + " series and was truncated.");
                    }
                    int count = 0;
                    for (JsonNode entry : arr) {
                        if (++count > MAX_SERIES_SCAN_LIMIT) break;
                        // Defense in depth: verify every returned series belongs to our authorized namespace & owned pods!
                        String seriesNs = entry.path("namespace").asText("");
                        String seriesPod = entry.path("pod").asText("");
                        if (!ns.equals(seriesNs) || !scopedPodNames.contains(seriesPod)) continue;
                        String name = entry.path("__name__").asText("");
                        if (PROM_METRIC_NAME.matcher(name).matches() && !EXCLUDED_APP_METRICS.contains(name)
                                && !name.startsWith("container_") && !name.startsWith("ALERTS")) {
                            rawMetricNames.add(name);
                        }
                    }
                }
            }

            // Optional metadata enrichment (type, help, unit)
            Map<String, PromMetadata> metadata = fetchMetadata(transport, base);

            // Group histogram families (_bucket / _sum / _count) into one logical entry
            Set<String> histogramBases = new TreeSet<>();
            for (String name : rawMetricNames) {
                if (name.endsWith("_bucket")) {
                    String baseName = name.substring(0, name.length() - "_bucket".length());
                    if (PROM_METRIC_NAME.matcher(baseName).matches()) histogramBases.add(baseName);
                }
            }
            record DiscoveredFamily(String name, String type, String unit, String help) {}
            List<DiscoveredFamily> families = new ArrayList<>();
            for (String baseName : histogramBases) {
                PromMetadata meta = metadata.get(baseName);
                String unit = inferUnit(baseName, meta == null ? "" : meta.unit(), true);
                families.add(new DiscoveredFamily(baseName, "HISTOGRAM", unit, meta == null ? "" : meta.help()));
            }
            for (String name : rawMetricNames) {
                if (isHistogramComponent(name, histogramBases)) continue;
                PromMetadata meta = metadata.get(name);
                String type = inferMetricType(name, meta == null ? "" : meta.type());
                String unit = inferUnit(name, meta == null ? "" : meta.unit(), false);
                families.add(new DiscoveredFamily(name, type, unit, meta == null ? "" : meta.help()));
            }

            if (families.size() > MAX_DISCOVERED_APP_METRICS) {
                truncated = true;
                warnings.add("Metric catalog capped at " + MAX_DISCOVERED_APP_METRICS + " application metric families (discovered " + families.size() + ").");
                families = families.subList(0, MAX_DISCOVERED_APP_METRICS);
            }

            Instant latestSampleAt = maxInstant(disk.timestamp(), netRx.timestamp(), netTx.timestamp());
            for (var family : families) {
                String expr = buildInstantPromql(family.name(), family.type(), ns, podRegex);
                ScalarSample sample = queryInstantScalar(transport, base, expr, now);
                collectWarnings(warnings, sample.warnings());
                Double value = sample.value();
                if (value != null && "HISTOGRAM".equals(family.type()) && "ms".equals(family.unit()) && family.name().endsWith("_seconds")) {
                    value = value * 1000.0;
                }
                if (sample.timestamp() != null && (latestSampleAt == null || sample.timestamp().isAfter(latestSampleAt))) {
                    latestSampleAt = sample.timestamp();
                }
                metrics.add(new CatalogMetric(
                        "prom:" + family.name(),
                        family.name(),
                        humanizeMetricName(family.name(), family.type()),
                        "APPLICATION",
                        "PROMETHEUS_APPLICATION",
                        "Prometheus",
                        family.type(),
                        family.unit(),
                        podFilter != null ? "POD" : "APPLICATION",
                        podFilter != null ? ns + "/" + podFilter : ns + "/" + target.deployment(),
                        value,
                        sample.timestamp(),
                        sample.status(),
                        "AVAILABLE".equals(sample.status()) ? null : sample.reason(),
                        "AVAILABLE".equals(sample.status()) ? null : "Verify this metric is actively scraped by Prometheus in namespace " + ns + ".",
                        true));
            }

            boolean anyPromAvailable = metrics.stream().anyMatch(m -> "AVAILABLE".equals(m.status()));
            String overallStatus = anyPromAvailable ? "AVAILABLE" : "NO_DATA";
            String overallReason = anyPromAvailable
                    ? "Prometheus connected; discovered " + families.size() + " application metric family(ies)."
                    : "Prometheus API is Ready, but no active series matched namespace=\"" + ns + "\" and owned Pods.";
            String overallGuide = anyPromAvailable ? null
                    : "Expose a /metrics endpoint on your service Pods and configure Prometheus scraping (or kubelet/cAdvisor for disk and network).";

            return new PromDiscoveryOutcome(
                    new SourceStatus("prometheus", "Prometheus", overallStatus, overallReason, latestSampleAt, overallGuide),
                    metrics, truncated, warnings);
        } catch (Exception error) {
            String status = mapExceptionToStatus(error);
            String reason = "Prometheus query failed (" + status.toLowerCase(Locale.ROOT).replace('_', ' ') + ").";
            String guide = "Check Prometheus URL, TLS CA, and network connectivity from Loadpilot.";
            addMissingCadvisorMetrics(metrics, containerScopeDetail, podScopeDetail, status, reason, guide);
            return new PromDiscoveryOutcome(new SourceStatus("prometheus", "Prometheus", status, reason, null, guide), metrics, false, warnings);
        }
    }

    private SeriesResponse executeSeriesQuery(
            Target target,
            ConnectionStore.Material config,
            String metricId,
            String rangeName,
            RangeSpec range,
            String podFilter) {
        Instant end = clock.instant();
        Instant start = end.minus(range.duration());
        if (config == null) {
            return emptySeries(target.id(), metricId, metricId, metricId, "", "KUBERNETES_API", "Not connected",
                    "CONTAINER", target.namespace() + "/" + target.deployment(), rangeName, range.stepSeconds(),
                    start, end, end, "NOT_CONFIGURED", "Connect a Kubernetes cluster to query metric history.");
        }

        Inspection inspection = inspector.resources(target.id());
        List<String> ownedPods = inspection.pods() == null ? List.of() : inspection.pods().stream()
                .map(Inspection.Pod::name)
                .filter(name -> name != null && DNS_LABEL.matcher(name).matches())
                .distinct()
                .sorted()
                .toList();
        if (podFilter != null && !ownedPods.contains(podFilter)) {
            throw new ConnectionProblem(403, "SCOPE_DENIED",
                    "Selected Pod is not owned by this service's authorized Deployment.");
        }
        List<String> scopedPods = podFilter == null ? ownedPods : List.of(podFilter);
        String podRegex = String.join("|", scopedPods);
        String ns = target.namespace();
        String container = target.container();
        String containerScope = podFilter != null ? ns + "/" + podFilter + "/" + container : ns + "/" + target.deployment() + " (" + container + ")";
        String podScope = podFilter != null ? "Pod-level (" + ns + "/" + podFilter + ")" : "Pod-level network (" + ns + "/" + target.deployment() + ")";

        // Determine PromQL expression, unit, scaling, and fallback behavior
        String promql = null;
        String metricName = metricId;
        String displayName = metricId;
        String unit = "";
        String source = "PROMETHEUS_APPLICATION";
        String sourceLabel = "Prometheus";
        String scope = podFilter != null ? "POD" : "APPLICATION";
        String scopeDetail = podFilter != null ? ns + "/" + podFilter : ns + "/" + target.deployment();
        double multiplier = 1.0;
        boolean allowResourceFallback = false;

        if ("k8s:cpu_usage_millicores".equals(metricId)) {
            metricName = "container_cpu_usage_millicores";
            displayName = "CPU usage";
            unit = "mCPU";
            source = "PROMETHEUS_CADVISOR";
            sourceLabel = "Prometheus (cAdvisor)";
            scope = "CONTAINER";
            scopeDetail = containerScope;
            promql = scopedPods.isEmpty() ? null
                    : "sum(rate(container_cpu_usage_seconds_total{namespace=\"" + ns + "\",pod=~\"" + podRegex + "\",container=\"" + container + "\"}[2m])) * 1000";
            allowResourceFallback = true;
        } else if ("k8s:memory_working_set_mib".equals(metricId)) {
            metricName = "container_memory_working_set_mib";
            displayName = "Memory usage";
            unit = "MiB";
            source = "PROMETHEUS_CADVISOR";
            sourceLabel = "Prometheus (cAdvisor)";
            scope = "CONTAINER";
            scopeDetail = containerScope;
            promql = scopedPods.isEmpty() ? null
                    : "sum(container_memory_working_set_bytes{namespace=\"" + ns + "\",pod=~\"" + podRegex + "\",container=\"" + container + "\"}) / 1048576";
            allowResourceFallback = true;
        } else if ("prom:container_fs_usage_bytes".equals(metricId)) {
            metricName = "container_fs_usage_bytes";
            displayName = "Disk usage";
            unit = "MiB";
            source = "PROMETHEUS_CADVISOR";
            sourceLabel = "Prometheus (cAdvisor)";
            scope = "CONTAINER";
            scopeDetail = containerScope;
            promql = scopedPods.isEmpty() ? null
                    : "sum(container_fs_usage_bytes{namespace=\"" + ns + "\",pod=~\"" + podRegex + "\",container=\"" + container + "\"})";
            multiplier = 1.0 / BYTES_PER_MIB;
        } else if ("prom:container_network_receive_bytes_total".equals(metricId)) {
            metricName = "container_network_receive_bytes_total";
            displayName = "Network receive rate";
            unit = "KiB/s";
            source = "PROMETHEUS_CADVISOR";
            sourceLabel = "Prometheus (cAdvisor)";
            scope = "POD";
            scopeDetail = podScope;
            promql = scopedPods.isEmpty() ? null
                    : "sum(rate(container_network_receive_bytes_total{namespace=\"" + ns + "\",pod=~\"" + podRegex + "\",interface!=\"lo\"}[2m]))";
            multiplier = 1.0 / BYTES_PER_KIB;
        } else if ("prom:container_network_transmit_bytes_total".equals(metricId)) {
            metricName = "container_network_transmit_bytes_total";
            displayName = "Network transmit rate";
            unit = "KiB/s";
            source = "PROMETHEUS_CADVISOR";
            sourceLabel = "Prometheus (cAdvisor)";
            scope = "POD";
            scopeDetail = podScope;
            promql = scopedPods.isEmpty() ? null
                    : "sum(rate(container_network_transmit_bytes_total{namespace=\"" + ns + "\",pod=~\"" + podRegex + "\",interface!=\"lo\"}[2m]))";
            multiplier = 1.0 / BYTES_PER_KIB;
        } else if (metricId.startsWith("prom:")) {
            metricName = metricId.substring("prom:".length());
            String inferredType = inferMetricType(metricName, "");
            boolean histogramHint = metricName.endsWith("_duration_seconds") || metricName.endsWith("_latency_seconds")
                    || metricName.endsWith("_seconds") && !metricName.endsWith("_total");
            unit = inferUnit(metricName, "", histogramHint);
            displayName = humanizeMetricName(metricName, inferredType);
            if (!scopedPods.isEmpty()) {
                promql = buildRangePromql(metricName, inferredType, ns, podRegex);
            }
        } else {
            return emptySeries(target.id(), metricId, metricName, displayName, unit, "KUBERNETES_API", "Kubernetes API",
                    scope, scopeDetail, rangeName, range.stepSeconds(), start, end, end,
                    "NO_DATA", "Historical range queries are not available for this metric.");
        }

        // Try Prometheus query_range when Prometheus is configured & pods exist
        if (promql != null && !config.prometheusUrl().isBlank() && !config.prometheusUnavailable()) {
            SeriesResponse promSeries = executeSeriesAgainstPrometheus(
                    config, target, metricId, metricName, displayName, unit, source, sourceLabel,
                    scope, scopeDetail, rangeName, range, start, end, ns, podRegex, promql, multiplier, allowResourceFallback);
            if (promSeries != null && "SHARED_KUBERNETES".equals(config.prometheusAuthMode())
                    && isAuthRejectedStatus(promSeries.status())) {
                ConnectionStore.Material refreshed = reloadMaterial(target.id());
                if (hasRotatedSharedCredential(config, refreshed)) {
                    promSeries = executeSeriesAgainstPrometheus(
                            refreshed, target, metricId, metricName, displayName, unit, source, sourceLabel,
                            scope, scopeDetail, rangeName, range, start, end, ns, podRegex, promql, multiplier, allowResourceFallback);
                }
            }
            if (promSeries != null) return promSeries;
        }

        // Fallback for CPU/Memory: use persisted experiment_resource_sample history + live PodMetrics point
        if (allowResourceFallback) {
            boolean isCpu = "k8s:cpu_usage_millicores".equals(metricId);
            List<SeriesPoint> points = loadRecordedResourceSamples(target.id(), start, end, isCpu);
            // Append live PodMetrics point if fresh and valid
            if (inspection.kubernetes() != null && "READY".equals(inspection.kubernetes().state())
                    && inspection.pods() != null && !inspection.pods().isEmpty()) {
                List<Inspection.Pod> targetPods = podFilter == null
                        ? inspection.pods()
                        : inspection.pods().stream().filter(p -> podFilter.equals(p.name())).toList();
                BigDecimal sum = BigDecimal.ZERO;
                boolean allValid = !targetPods.isEmpty();
                Instant ts = inspection.collectedAt();
                for (var pod : targetPods) {
                    var u = pod.usage();
                    if (u == null || !"READY".equals(u.state()) || u.cpuMillicores() == null || u.memoryBytes() == null) {
                        allValid = false;
                        break;
                    }
                    sum = sum.add(isCpu ? u.cpuMillicores() : u.memoryBytes());
                    if (u.timestamp() != null) ts = u.timestamp();
                }
                if (allValid) {
                    double val = isCpu ? sum.doubleValue() : sum.doubleValue() / BYTES_PER_MIB;
                    points = new ArrayList<>(points);
                    points.add(new SeriesPoint(ts, val));
                }
            }
            if (!points.isEmpty()) {
                return new SeriesResponse(
                        target.id(), metricId, metricName, displayName, unit,
                        "KUBERNETES_POD_METRICS", "Kubernetes PodMetrics", scope, scopeDetail,
                        rangeName, range.stepSeconds(), start, end, end,
                        "AVAILABLE",
                        "Showing live PodMetrics and recorded run samples. Configure Prometheus with cAdvisor scraping for continuous historical charts.",
                        false, List.of(), List.copyOf(points));
            }
            return emptySeries(target.id(), metricId, metricName, displayName, unit,
                    "KUBERNETES_POD_METRICS", "Kubernetes PodMetrics", scope, scopeDetail,
                    rangeName, range.stepSeconds(), start, end, end,
                    "NO_DATA", "No historical CPU/memory samples in this time range. Configure Prometheus with cAdvisor scraping for continuous history.");
        }

        return emptySeries(target.id(), metricId, metricName, displayName, unit, source, sourceLabel,
                scope, scopeDetail, rangeName, range.stepSeconds(), start, end, end,
                config.prometheusUrl().isBlank() ? "NOT_CONFIGURED" : "NO_DATA",
                config.prometheusUrl().isBlank()
                        ? "Configure Prometheus in connection settings to query historical charts."
                        : "No matching Prometheus samples found for this service.");
    }

    private SeriesResponse executeSeriesAgainstPrometheus(
            ConnectionStore.Material config, Target target, String metricId, String metricName,
            String displayName, String unit, String source, String sourceLabel, String scope, String scopeDetail,
            String rangeName, RangeSpec range, Instant start, Instant end, String ns, String podRegex,
            String promql, double multiplier, boolean allowResourceFallback) {
        String base = sanitizePrometheusBase(config.prometheusUrl());
        try (var transport = new ReadOnlyHttp(policy, base, config.prometheusCa(), config.prometheusToken(), true)) {
            if (metricId.startsWith("prom:") && !metricName.startsWith("container_") && !metricName.endsWith("_total")) {
                if (metricName.endsWith("_seconds") || metricName.contains("duration") || metricName.contains("latency")) {
                    String histPromql = "histogram_quantile(0.95, sum by (le) (rate(" + metricName + "_bucket{namespace=\"" + ns + "\",pod=~\"" + podRegex + "\"}[5m])))";
                    var histResp = executePromQueryRange(transport, base, histPromql, start, end, range.stepSeconds(),
                            metricName.endsWith("_seconds") ? 1000.0 : 1.0);
                    if ("AVAILABLE".equals(histResp.status()) && !histResp.points().isEmpty()) {
                        return new SeriesResponse(
                                target.id(), metricId, metricName, humanizeMetricName(metricName, "HISTOGRAM"),
                                metricName.endsWith("_seconds") ? "ms" : unit,
                                source, sourceLabel, scope, scopeDetail, rangeName, range.stepSeconds(),
                                start, end, end, histResp.status(), histResp.reason(),
                                histResp.truncated(), histResp.warnings(), histResp.points());
                    }
                }
            }
            var promResp = executePromQueryRange(transport, base, promql, start, end, range.stepSeconds(), multiplier);
            if ("AVAILABLE".equals(promResp.status()) || !allowResourceFallback) {
                return new SeriesResponse(
                        target.id(), metricId, metricName, displayName, unit,
                        source, sourceLabel, scope, scopeDetail, rangeName, range.stepSeconds(),
                        start, end, end, promResp.status(), promResp.reason(),
                        promResp.truncated(), promResp.warnings(), promResp.points());
            }
            return null;
        } catch (Exception error) {
            if (!allowResourceFallback) {
                String status = mapExceptionToStatus(error);
                return emptySeries(target.id(), metricId, metricName, displayName, unit, source, sourceLabel,
                        scope, scopeDetail, rangeName, range.stepSeconds(), start, end, end,
                        status, "Prometheus historical query failed (" + status.toLowerCase(Locale.ROOT).replace('_', ' ') + ").");
            }
            return null;
        }
    }

    private ConnectionStore.Material reloadMaterial(UUID targetId) {
        try {
            return connections.material(targetId);
        } catch (ConnectionProblem unavailable) {
            return null;
        }
    }

    private static boolean isAuthRejectedStatus(String status) {
        return "FORBIDDEN".equals(status) || "UNAUTHORIZED".equals(status) || "TOKEN_EXPIRED".equals(status);
    }

    private static boolean hasRotatedSharedCredential(ConnectionStore.Material before, ConnectionStore.Material after) {
        return after != null
                && !after.prometheusUnavailable()
                && "SHARED_KUBERNETES".equals(after.prometheusAuthMode())
                && (after.version() != before.version()
                        || !Objects.equals(after.prometheusToken(), before.prometheusToken()));
    }

    private record PromRangeResult(String status, String reason, boolean truncated, List<String> warnings, List<SeriesPoint> points) {}

    private PromRangeResult executePromQueryRange(
            ReadOnlyHttp transport, String base, String promql, Instant start, Instant end, int stepSeconds, double multiplier)
            throws IOException {
        String url = base + "/api/v1/query_range?query=" + urlEncode(promql)
                + "&start=" + start.getEpochSecond()
                + "&end=" + end.getEpochSecond()
                + "&step=" + stepSeconds;
        var response = transport.get(url);
        if (response.status() != 200) {
            return new PromRangeResult(mapHttpStatus(response.status(), ""), "Prometheus returned HTTP " + response.status() + ".", false, List.of(), List.of());
        }
        JsonNode root = json.readTree(response.body());
        List<String> warnings = new ArrayList<>();
        collectJsonWarnings(warnings, root.path("warnings"));
        if (!"success".equals(root.path("status").asText())) {
            return new PromRangeResult("INVALID_RESPONSE", "Prometheus query_range did not succeed.", false, warnings, List.of());
        }
        JsonNode results = root.path("data").path("result");
        if (!results.isArray() || results.isEmpty()) {
            return new PromRangeResult("NO_DATA", "Prometheus returned no samples in this time range.", false, warnings, List.of());
        }
        JsonNode values = results.get(0).path("values");
        if (!values.isArray() || values.isEmpty()) {
            return new PromRangeResult("NO_DATA", "Prometheus returned an empty series in this time range.", false, warnings, List.of());
        }
        boolean truncated = values.size() > MAX_RANGE_POINTS;
        if (truncated) {
            warnings.add("Time series exceeded " + MAX_RANGE_POINTS + " points and was truncated.");
        }
        List<SeriesPoint> points = new ArrayList<>(Math.min(values.size(), MAX_RANGE_POINTS));
        int validCount = 0;
        for (int i = 0; i < values.size() && i < MAX_RANGE_POINTS; i++) {
            JsonNode pair = values.get(i);
            if (!pair.isArray() || pair.size() < 2) continue;
            double sec = pair.get(0).asDouble(Double.NaN);
            if (!Double.isFinite(sec)) continue;
            Instant ts = Instant.ofEpochMilli(Math.round(sec * 1000.0));
            Double parsed = parseNumericValue(pair.get(1).asText(""));
            if (parsed != null) {
                parsed = parsed * multiplier;
                if (Double.isFinite(parsed) && parsed >= 0.0) {
                    points.add(new SeriesPoint(ts, parsed));
                    validCount++;
                } else {
                    points.add(new SeriesPoint(ts, null));
                }
            } else {
                points.add(new SeriesPoint(ts, null));
            }
        }
        if (validCount == 0) {
            return new PromRangeResult("NO_DATA", "No valid numeric points were present in this time range.", truncated, warnings, List.of());
        }
        return new PromRangeResult("AVAILABLE", null, truncated, List.copyOf(warnings), List.copyOf(points));
    }

    private ScalarSample queryInstantScalar(ReadOnlyHttp transport, String base, String promql, Instant now) {
        try {
            var response = transport.get(base + "/api/v1/query?query=" + urlEncode(promql));
            if (response.status() == 401 || response.status() == 403) {
                return new ScalarSample(null, null, "FORBIDDEN", "Prometheus denied query access (HTTP " + response.status() + ").", List.of());
            }
            if (response.status() != 200) {
                return new ScalarSample(null, null, "UNAVAILABLE", "Prometheus returned HTTP " + response.status() + ".", List.of());
            }
            JsonNode root = json.readTree(response.body());
            List<String> warnings = new ArrayList<>();
            collectJsonWarnings(warnings, root.path("warnings"));
            if (!"success".equals(root.path("status").asText())) {
                return new ScalarSample(null, null, "INVALID_RESPONSE", "Prometheus returned an unsuccessful query payload.", warnings);
            }
            JsonNode results = root.path("data").path("result");
            if (!results.isArray() || results.isEmpty()) {
                return new ScalarSample(null, null, "NO_DATA", "No active series returned for this metric.", warnings);
            }
            JsonNode pair = results.get(0).path("value");
            if (!pair.isArray() || pair.size() < 2) {
                return new ScalarSample(null, null, "INVALID_RESPONSE", "Malformed Prometheus sample tuple.", warnings);
            }
            double sampleSec = pair.get(0).asDouble(Double.NaN);
            if (!Double.isFinite(sampleSec)) {
                return new ScalarSample(null, null, "INVALID_RESPONSE", "Invalid sample timestamp.", warnings);
            }
            long sampleMs = Math.round(sampleSec * 1000.0);
            long nowMs = now.toEpochMilli();
            Instant ts = Instant.ofEpochMilli(sampleMs);
            if (sampleMs < nowMs - FRESHNESS_BOUND_MS || sampleMs > nowMs + 5_000L) {
                return new ScalarSample(null, ts, "STALE", "Latest sample is older than 120 seconds.", warnings);
            }
            Double val = parseNumericValue(pair.get(1).asText(""));
            if (val == null || val < 0.0) {
                return new ScalarSample(null, ts, "INVALID_RESPONSE", "Sample value was NaN, infinite, or negative.", warnings);
            }
            return new ScalarSample(val, ts, "AVAILABLE", null, warnings);
        } catch (Exception error) {
            return new ScalarSample(null, null, mapExceptionToStatus(error), "Could not query Prometheus.", List.of());
        }
    }

    private Map<String, PromMetadata> fetchMetadata(ReadOnlyHttp transport, String base) {
        Map<String, PromMetadata> map = new HashMap<>();
        try {
            var resp = transport.get(base + "/api/v1/metadata");
            if (resp.status() != 200) return map;
            JsonNode data = json.readTree(resp.body()).path("data");
            if (!data.isObject()) return map;
            for (var entry : data.properties()) {
                JsonNode list = entry.getValue();
                if (list.isArray() && !list.isEmpty()) {
                    JsonNode first = list.get(0);
                    map.put(entry.getKey(), new PromMetadata(
                            first.path("type").asText(""),
                            first.path("help").asText(""),
                            first.path("unit").asText("")));
                }
            }
        } catch (Exception ignored) {
            // /api/v1/metadata is optional across Prometheus-compatible servers.
        }
        return map;
    }

    private void addK6Metrics(Target target, List<SourceStatus> sources, List<CatalogMetric> metrics) {
        K6EvidenceSnapshot latest = loadLatestK6Evidence(target.id());
        String status = latest != null ? "AVAILABLE" : "NO_DATA";
        String reason = latest != null
                ? "From latest saved load test run."
                : "No completed load test results recorded for this service yet.";
        String guide = latest != null ? null : "Run a bounded k6 load test to populate latency, throughput, and error rate metrics.";
        String scopeDetail = latest != null ? "Latest run (" + target.name() + ")" : target.name();
        sources.add(new SourceStatus("k6_results", "k6 Load Test Results", status, reason,
                latest == null ? null : latest.collectedAt(), guide));

        metrics.add(new CatalogMetric(
                "k6:http_latency_p95_ms", "k6_http_req_duration_p95_ms", "HTTP p95 latency",
                "APPLICATION", "K6_RESULTS", "k6 Results", "SUMMARY", "ms",
                "RUN", scopeDetail,
                latest == null ? null : latest.p95Ms(),
                latest == null ? null : latest.collectedAt(),
                latest != null && latest.p95Ms() != null ? "AVAILABLE" : "NO_DATA",
                latest != null && latest.p95Ms() != null ? null : reason,
                guide, false));
        metrics.add(new CatalogMetric(
                "k6:http_throughput_rps", "k6_http_reqs_rate", "HTTP throughput",
                "APPLICATION", "K6_RESULTS", "k6 Results", "GAUGE", "req/s",
                "RUN", scopeDetail,
                latest == null ? null : latest.throughputRps(),
                latest == null ? null : latest.collectedAt(),
                latest != null && latest.throughputRps() != null ? "AVAILABLE" : "NO_DATA",
                latest != null && latest.throughputRps() != null ? null : reason,
                guide, false));
        metrics.add(new CatalogMetric(
                "k6:http_error_rate_pct", "k6_http_req_failed_pct", "HTTP error rate",
                "APPLICATION", "K6_RESULTS", "k6 Results", "GAUGE", "%",
                "RUN", scopeDetail,
                latest == null ? null : latest.errorRatePct(),
                latest == null ? null : latest.collectedAt(),
                latest != null && latest.errorRatePct() != null ? "AVAILABLE" : "NO_DATA",
                latest != null && latest.errorRatePct() != null ? null : reason,
                guide, false));
    }

    private K6EvidenceSnapshot loadLatestK6Evidence(UUID targetId) {
        if (database == null) return null;
        try {
            var verdictRows = database.query("""
                    SELECT v.run_id, v.evidence_json, v.evaluated_at
                    FROM experiment_measurement_verdict v
                    JOIN experiment_run r ON r.id = v.run_id
                    WHERE r.target_id = ?
                    ORDER BY v.evaluated_at DESC
                    LIMIT 1
                    """, (row, i) -> Map.of(
                    "runId", row.getObject("run_id", UUID.class),
                    "evidenceJson", row.getString("evidence_json"),
                    "at", row.getObject("evaluated_at", OffsetDateTime.class).toInstant()), targetId);
            if (!verdictRows.isEmpty()) {
                var first = verdictRows.getFirst();
                JsonNode ev = json.readTree((String) first.get("evidenceJson"));
                Double p95 = ev.path("p95LatencyMs").isNumber() ? ev.path("p95LatencyMs").asDouble() : null;
                Double windowSec = ev.path("windowDurationSeconds").isNumber() ? ev.path("windowDurationSeconds").asDouble() : null;
                Long total = ev.path("totalRequests").isIntegralNumber() ? ev.path("totalRequests").asLong() : null;
                Long failed = ev.path("failedRequests").isIntegralNumber() ? ev.path("failedRequests").asLong() : null;
                Double rps = (total != null && windowSec != null && windowSec > 0) ? total / windowSec : null;
                Double errPct = (total != null && total > 0 && failed != null) ? (failed * 100.0) / total : null;
                Instant at = (Instant) first.get("at");
                if (p95 != null || rps != null || errPct != null) {
                    return new K6EvidenceSnapshot(p95, rps, errPct, at, (UUID) first.get("runId"));
                }
            }
            var workerRows = database.query("""
                    SELECT w.run_id, w.result_json, w.recorded_at
                    FROM experiment_worker_result w
                    JOIN experiment_run r ON r.id = w.run_id
                    WHERE r.target_id = ?
                    ORDER BY w.recorded_at DESC
                    LIMIT 1
                    """, (row, i) -> Map.of(
                    "runId", row.getObject("run_id", UUID.class),
                    "resultJson", row.getString("result_json"),
                    "at", row.getObject("recorded_at", OffsetDateTime.class).toInstant()), targetId);
            if (!workerRows.isEmpty()) {
                var first = workerRows.getFirst();
                JsonNode res = json.readTree((String) first.get("resultJson"));
                Double p95 = res.path("p95LatencyMs").isNumber() ? res.path("p95LatencyMs").asDouble() : null;
                Double rps = res.path("requestsPerSecond").isNumber() ? res.path("requestsPerSecond").asDouble() : null;
                Double errRatio = res.path("errorRatio").isNumber() ? res.path("errorRatio").asDouble() : null;
                Double errPct = errRatio == null ? null : errRatio * 100.0;
                if (p95 != null || rps != null || errPct != null) {
                    return new K6EvidenceSnapshot(p95, rps, errPct, (Instant) first.get("at"), (UUID) first.get("runId"));
                }
            }
        } catch (Exception ignored) {
            // Best-effort k6 summary lookup never fails catalog discovery.
        }
        return null;
    }

    private List<SeriesPoint> loadRecordedResourceSamples(UUID targetId, Instant start, Instant end, boolean cpu) {
        if (database == null) return List.of();
        try {
            return database.query("""
                    SELECT s.sampled_at, s.cpu_millicores_sum, s.memory_mib_sum
                    FROM experiment_resource_sample s
                    JOIN experiment_run r ON r.id = s.run_id
                    WHERE r.target_id = ?
                      AND s.state = 'FRESH'
                      AND s.sampled_at >= ?
                      AND s.sampled_at <= ?
                    ORDER BY s.sampled_at ASC
                    LIMIT 240
                    """, (row, i) -> {
                Instant ts = row.getObject("sampled_at", OffsetDateTime.class).toInstant();
                Object raw = cpu ? row.getObject("cpu_millicores_sum") : row.getObject("memory_mib_sum");
                Double val = raw == null ? null : ((Number) raw).doubleValue();
                return new SeriesPoint(ts, val);
            }, targetId, OffsetDateTime.ofInstant(start, ZoneOffset.UTC),
                    OffsetDateTime.ofInstant(end, ZoneOffset.UTC));
        } catch (Exception ignored) {
            return List.of();
        }
    }

    private static void addMissingCadvisorMetrics(
            List<CatalogMetric> metrics, String containerScope, String podScope,
            String status, String reason, String guidance) {
        metrics.add(new CatalogMetric(
                "prom:container_fs_usage_bytes", "container_fs_usage_bytes", "Disk usage",
                "CONTAINER", "PROMETHEUS_CADVISOR", "Prometheus (cAdvisor)", "GAUGE", "MiB",
                "CONTAINER", containerScope, null, null, status, reason, guidance, true));
        metrics.add(new CatalogMetric(
                "prom:container_network_receive_bytes_total", "container_network_receive_bytes_total", "Network receive rate",
                "POD", "PROMETHEUS_CADVISOR", "Prometheus (cAdvisor)", "COUNTER", "KiB/s",
                "POD", podScope, null, null, status, reason, guidance, true));
        metrics.add(new CatalogMetric(
                "prom:container_network_transmit_bytes_total", "container_network_transmit_bytes_total", "Network transmit rate",
                "POD", "PROMETHEUS_CADVISOR", "Prometheus (cAdvisor)", "COUNTER", "KiB/s",
                "POD", podScope, null, null, status, reason, guidance, true));
    }

    private ConnectionStore.Material safeMaterial(UUID targetId) {
        try { return connections.material(targetId); }
        catch (ConnectionProblem unavailable) { return null; }
    }

    private static String normalizePodFilter(String rawPodFilter) {
        if (rawPodFilter == null || rawPodFilter.isBlank()) return null;
        String pod = rawPodFilter.trim();
        if (!DNS_LABEL.matcher(pod).matches()) {
            throw new ConnectionProblem(400, "INVALID_METRIC_QUERY", "Invalid Pod name filter.");
        }
        return pod;
    }

    static String validateMetricId(String rawMetricId) {
        if (rawMetricId == null || rawMetricId.isBlank()) {
            throw new ConnectionProblem(400, "INVALID_METRIC_QUERY", "Metric ID is required.");
        }
        String id = rawMetricId.trim();
        if (Set.of("k8s:cpu_usage_millicores", "k8s:memory_working_set_mib", "k8s:ready_replicas",
                "k8s:desired_replicas", "k8s:ready_pods", "k8s:pod_restarts",
                "k6:http_latency_p95_ms", "k6:http_throughput_rps", "k6:http_error_rate_pct").contains(id)) {
            return id;
        }
        if (id.startsWith("prom:")) {
            String name = id.substring("prom:".length());
            if (PROM_METRIC_NAME.matcher(name).matches()) {
                return id;
            }
        }
        throw new ConnectionProblem(400, "INVALID_METRIC_QUERY",
                "Unsupported or invalid metric identifier. Custom PromQL selectors are not allowed.");
    }

    private static String sanitizePrometheusBase(String url) {
        String base = url.trim().replaceAll("/+$", "");
        String lower = base.toLowerCase(Locale.ROOT);
        if (lower.contains("/api/v1/admin") || lower.endsWith("/-/reload") || lower.endsWith("/-/quit")) {
            throw new ConnectionProblem(403, "SCOPE_DENIED", "Prometheus administrative endpoints are not permitted.");
        }
        return base;
    }

    private static String buildInstantPromql(String name, String type, String ns, String podRegex) {
        String selector = "{namespace=\"" + ns + "\",pod=~\"" + podRegex + "\"}";
        if ("HISTOGRAM".equals(type)) {
            return "histogram_quantile(0.95, sum by (le) (rate(" + name + "_bucket" + selector + "[5m])))";
        }
        if ("COUNTER".equals(type)) {
            return "sum(rate(" + name + selector + "[5m]))";
        }
        return "sum(" + name + selector + ")";
    }

    private static String buildRangePromql(String name, String type, String ns, String podRegex) {
        return buildInstantPromql(name, type, ns, podRegex);
    }

    private static boolean isHistogramComponent(String name, Set<String> histogramBases) {
        for (String suffix : List.of("_bucket", "_sum", "_count")) {
            if (name.endsWith(suffix)) {
                String base = name.substring(0, name.length() - suffix.length());
                if (histogramBases.contains(base)) return true;
            }
        }
        return false;
    }

    private static String inferMetricType(String name, String promType) {
        if ("counter".equalsIgnoreCase(promType)) return "COUNTER";
        if ("gauge".equalsIgnoreCase(promType)) return "GAUGE";
        if ("histogram".equalsIgnoreCase(promType)) return "HISTOGRAM";
        if ("summary".equalsIgnoreCase(promType)) return "SUMMARY";
        if (name.endsWith("_total") || name.endsWith("_count")) return "COUNTER";
        return "GAUGE";
    }

    private static String inferUnit(String name, String promUnit, boolean histogram) {
        if (promUnit != null && !promUnit.isBlank()) return promUnit;
        if (histogram && name.endsWith("_seconds")) return "ms";
        if (name.endsWith("_seconds_total")) return "s/s";
        if (name.endsWith("_seconds")) return "s";
        if (name.endsWith("_milliseconds") || name.endsWith("_ms")) return "ms";
        if (name.endsWith("_bytes_total")) return "bytes/s";
        if (name.endsWith("_bytes")) return "bytes";
        if (name.endsWith("_ratio")) return "ratio";
        if (name.endsWith("_percent") || name.endsWith("_pct")) return "%";
        if (name.endsWith("_total")) return "/s";
        return "";
    }

    private static String humanizeMetricName(String name, String type) {
        String clean = name.replace('_', ' ').trim();
        if (clean.isEmpty()) return name;
        String titled = Character.toUpperCase(clean.charAt(0)) + clean.substring(1);
        if ("HISTOGRAM".equals(type)) return titled + " (p95)";
        if ("COUNTER".equals(type) && !titled.toLowerCase(Locale.ROOT).contains("rate")) return titled + " rate";
        return titled;
    }

    private static Double parseNumericValue(String raw) {
        if (raw == null || raw.isBlank()) return null;
        if (raw.equalsIgnoreCase("NaN") || raw.equalsIgnoreCase("Inf")
                || raw.equalsIgnoreCase("+Inf") || raw.equalsIgnoreCase("-Inf")) {
            return null;
        }
        try {
            double val = Double.parseDouble(raw);
            return Double.isFinite(val) ? val : null;
        } catch (NumberFormatException ignored) {
            return null;
        }
    }

    private static String mapCheckToCatalogStatus(String state) {
        if (state == null) return "UNAVAILABLE";
        return switch (state) {
            case "READY" -> "AVAILABLE";
            case "NOT_CONFIGURED" -> "NOT_CONFIGURED";
            case "UNAUTHORIZED", "FORBIDDEN", "TOKEN_EXPIRED" -> "FORBIDDEN";
            case "INCOMPLETE" -> "NO_DATA";
            case "INVALID_RESPONSE", "RESPONSE_TOO_LARGE" -> "INVALID_RESPONSE";
            default -> "UNAVAILABLE";
        };
    }

    private static String mapHttpStatus(int status, String token) {
        if (status == 401 || status == 403) return "FORBIDDEN";
        return "UNAVAILABLE";
    }

    private static String httpReason(int status, String source, String token) {
        if (status == 401) {
            Instant exp = JwtExpiry.extractExpiry(token);
            if (exp != null && !exp.isAfter(Instant.now())) {
                return source + " bearer token expired at " + exp + " UTC.";
            }
            return source + " rejected authentication (HTTP 401).";
        }
        if (status == 403) return source + " denied access (HTTP 403).";
        return source + " returned HTTP " + status + ".";
    }

    private static String mapExceptionToStatus(Exception error) {
        if (error instanceof ConnectionProblem cp) {
            return cp.status() == 403 ? "FORBIDDEN" : "UNAVAILABLE";
        }
        return "UNAVAILABLE";
    }

    private static SeriesResponse emptySeries(
            UUID targetId, String metricId, String metricName, String displayName, String unit,
            String source, String sourceLabel, String scope, String scopeDetail,
            String range, int stepSeconds, Instant start, Instant end, Instant collectedAt,
            String status, String reason) {
        return new SeriesResponse(targetId, metricId, metricName, displayName, unit, source, sourceLabel,
                scope, scopeDetail, range, stepSeconds, start, end, collectedAt, status, reason,
                false, List.of(), List.of());
    }

    private static void collectJsonWarnings(List<String> target, JsonNode node) {
        if (node == null || !node.isArray()) return;
        for (JsonNode w : node) {
            String text = w.asText("").trim();
            if (!text.isEmpty() && !target.contains(text) && target.size() < 10) {
                target.add(text.length() > 240 ? text.substring(0, 240) : text);
            }
        }
    }

    private static void collectWarnings(List<String> target, List<String> additions) {
        if (additions == null) return;
        for (String w : additions) {
            if (!w.isBlank() && !target.contains(w) && target.size() < 10) target.add(w);
        }
    }

    private static Instant maxInstant(Instant... values) {
        Instant max = null;
        for (Instant v : values) {
            if (v != null && (max == null || v.isAfter(max))) max = v;
        }
        return max;
    }

    private static String urlEncode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8);
    }

    private static <T> T join(CompletableFuture<T> future) {
        try { return future.join(); }
        catch (CompletionException failed) {
            if (failed.getCause() instanceof RuntimeException runtime) throw runtime;
            throw new IllegalStateException("Metric lookup failed.", failed.getCause());
        }
    }

    private <K, V> void pruneIfNeeded(ConcurrentHashMap<K, Cached<V>> cache) {
        if (cache.size() < MAX_CACHE_ENTRIES) return;
        Instant now = clock.instant();
        cache.entrySet().removeIf(entry -> !entry.getValue().expiresAt().isAfter(now));
        if (cache.size() >= MAX_CACHE_ENTRIES) {
            cache.clear();
        }
    }
}
