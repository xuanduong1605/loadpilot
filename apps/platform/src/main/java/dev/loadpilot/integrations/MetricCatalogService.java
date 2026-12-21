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
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

/**
 * Dynamically discovers available metrics and serves bounded, server-scoped historical time-series
 * queries across Kubernetes PodMetrics, Kubernetes API, Prometheus (cAdvisor + Pod-scoped and
 * verified Service-scoped application metrics), and saved k6 run evidence.
 *
 * Security invariants:
 * - All Prometheus selectors are generated strictly server-side from the target's authorized namespace,
 *   Deployment-owned Pods, selected container, and Kubernetes-verified Service identity; arbitrary PromQL,
 *   forged pod/service selectors, and unverified namespace-only fallbacks are rejected.
 * - Credentials are never exposed and Prometheus administrative paths are never invoked.
 * - Equivalent concurrent polls are coalesced and cached per (targetId, targetRevision, connectionRevision,
 *   credentialVersion, serviceBindingKey, scope) with strict project/target isolation and explicit eviction.
 * - Genuine zero values remain 0.0 (AVAILABLE); missing/stale/malformed/scope-unavailable data remains null
 *   with explicit status and machine-readable reasonCode.
 */
@Service
public class MetricCatalogService {
    private static final Pattern DNS_LABEL = Pattern.compile("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$");
    private static final Pattern PROM_METRIC_NAME = Pattern.compile("^[a-zA-Z_:][a-zA-Z0-9_:]{0,127}$");
    private static final Pattern PROM_LABEL_NAME = Pattern.compile("^[a-zA-Z_][a-zA-Z0-9_]{0,63}$");
    private static final double BYTES_PER_MIB = 1048576.0;
    private static final double BYTES_PER_KIB = 1024.0;
    private static final int MAX_DISCOVERED_APP_METRICS = 50;
    private static final int MAX_SERIES_SCAN_LIMIT = 500;
    private static final int MAX_RANGE_POINTS = 250;
    private static final int MAX_CACHE_ENTRIES = 512;
    private static final long CATALOG_CACHE_TTL_MS = 10_000L;
    private static final long SERIES_CACHE_TTL_MS = 15_000L;
    private static final long DESCRIPTOR_CACHE_TTL_MS = 60_000L;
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

    public enum MetricScope {
        CONTAINER, POD, SERVICE
    }

    public record ServiceCandidate(
            String serviceName,
            String serviceUid,
            Map<String, String> selector) {}

    public record ServiceBindingInfo(
            String status,
            String reasonCode,
            @JsonInclude(JsonInclude.Include.NON_NULL) String serviceName,
            @JsonInclude(JsonInclude.Include.NON_NULL) String serviceUid,
            boolean persisted,
            String message,
            List<ServiceCandidate> candidates) {}

    public record CapabilityStatus(
            String id,
            String name,
            String status,
            String reasonCode,
            String reason,
            @JsonInclude(JsonInclude.Include.NON_NULL) String scope,
            @JsonInclude(JsonInclude.Include.NON_NULL) Instant lastSampleAt,
            @JsonInclude(JsonInclude.Include.NON_NULL) String enableGuidance) {}

    public record SourceStatus(
            String id,
            String name,
            String status,
            String reason,
            @JsonInclude(JsonInclude.Include.NON_NULL) Instant lastSampleAt,
            @JsonInclude(JsonInclude.Include.NON_NULL) String enableGuidance,
            @JsonInclude(JsonInclude.Include.NON_NULL) String reasonCode) {
        public SourceStatus(String id, String name, String status, String reason,
                            Instant lastSampleAt, String enableGuidance) {
            this(id, name, status, reason, lastSampleAt, enableGuidance, null);
        }
    }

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
            boolean queryableHistory,
            @JsonInclude(JsonInclude.Include.NON_NULL) String reasonCode,
            @JsonInclude(JsonInclude.Include.NON_NULL) String serviceBinding) {
        public CatalogMetric(String id, String name, String displayName, String category, String source,
                             String sourceLabel, String metricType, String unit, String scope, String scopeDetail,
                             Double latestValue, Instant lastSampleAt, String status, String statusReason,
                             String enableGuidance, boolean queryableHistory) {
            this(id, name, displayName, category, source, sourceLabel, metricType, unit, scope, scopeDetail,
                    latestValue, lastSampleAt, status, statusReason, enableGuidance, queryableHistory, null, null);
        }
    }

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
            List<String> warnings,
            @JsonInclude(JsonInclude.Include.NON_NULL) ServiceBindingInfo serviceBinding,
            List<CapabilityStatus> capabilities) {
        public MetricCatalog(UUID targetId, String namespace, String deployment, String container,
                             String selectedPod, Instant collectedAt, long connectionRevision, long credentialVersion,
                             List<String> pods, List<SourceStatus> sources, List<CatalogMetric> metrics,
                             boolean truncated, List<String> warnings) {
            this(targetId, namespace, deployment, container, selectedPod, collectedAt, connectionRevision,
                    credentialVersion, pods, sources, metrics, truncated, warnings, null, List.of());
        }
    }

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
            List<SeriesPoint> points,
            @JsonInclude(JsonInclude.Include.NON_NULL) String reasonCode,
            @JsonInclude(JsonInclude.Include.NON_NULL) String serviceBinding) {
        public SeriesResponse(UUID targetId, String metricId, String metricName, String displayName, String unit,
                              String source, String sourceLabel, String scope, String scopeDetail, String range,
                              int stepSeconds, Instant start, Instant end, Instant collectedAt, String status,
                              String statusReason, boolean truncated, List<String> warnings, List<SeriesPoint> points) {
            this(targetId, metricId, metricName, displayName, unit, source, sourceLabel, scope, scopeDetail, range,
                    stepSeconds, start, end, collectedAt, status, statusReason, truncated, warnings, points, null, null);
        }
    }

    /**
     * Centralized, strictly validated server-side Prometheus scope selector.
     * Guarantees every discovery, instant, and historical query shares identical namespace,
     * Pod/container, or verified Kubernetes Service constraints.
     */
    static final class ScopedSelector {
        private final MetricScope scope;
        private final String namespace;
        private final String container;
        private final List<String> pods;
        private final String serviceName;
        private final String serviceUid;
        private final String namespaceLabel;
        private final String serviceLabel;

        private ScopedSelector(MetricScope scope, String namespace, String container, List<String> pods,
                               String serviceName, String serviceUid, String namespaceLabel, String serviceLabel) {
            if (namespace == null || !DNS_LABEL.matcher(namespace).matches()) {
                throw new ConnectionProblem(400, "INVALID_METRIC_QUERY", "Invalid namespace label for metric scope.");
            }
            this.scope = scope;
            this.namespace = namespace;
            this.container = container;
            this.pods = pods;
            this.serviceName = serviceName;
            this.serviceUid = serviceUid;
            this.namespaceLabel = namespaceLabel;
            this.serviceLabel = serviceLabel;
        }

        static ScopedSelector forContainer(String namespace, String container, List<String> pods, String nsLabel) {
            if (container == null || !DNS_LABEL.matcher(container).matches()) {
                throw new ConnectionProblem(400, "INVALID_METRIC_QUERY", "Invalid container label for metric scope.");
            }
            validatePods(pods);
            return new ScopedSelector(MetricScope.CONTAINER, namespace, container, List.copyOf(pods),
                    null, null, nsLabel, "service");
        }

        static ScopedSelector forPods(String namespace, List<String> pods, String nsLabel) {
            validatePods(pods);
            return new ScopedSelector(MetricScope.POD, namespace, null, List.copyOf(pods),
                    null, null, nsLabel, "service");
        }

        static ScopedSelector forService(String namespace, SystemInspector.VerifiedService service,
                                         String nsLabel, String svcLabel) {
            if (service == null || service.name() == null || !DNS_LABEL.matcher(service.name()).matches()
                    || service.uid() == null || service.uid().isBlank() || !namespace.equals(service.namespace())) {
                throw new ConnectionProblem(403, "SCOPE_DENIED", "Service-scoped query requires a verified Kubernetes Service binding.");
            }
            return new ScopedSelector(MetricScope.SERVICE, namespace, null, List.of(),
                    service.name(), service.uid(), nsLabel, svcLabel);
        }

        private static void validatePods(List<String> pods) {
            if (pods == null || pods.isEmpty()) {
                throw new ConnectionProblem(400, "INVALID_METRIC_QUERY", "Pod scope requires at least one verified owned Pod.");
            }
            for (String pod : pods) {
                if (pod == null || !DNS_LABEL.matcher(pod).matches()) {
                    throw new ConnectionProblem(403, "SCOPE_DENIED", "Pod scope contains an invalid Pod identifier.");
                }
            }
        }

        MetricScope scope() { return scope; }
        String namespace() { return namespace; }
        String namespaceLabel() { return namespaceLabel; }
        String serviceLabel() { return serviceLabel; }
        String serviceName() { return serviceName; }
        String serviceUid() { return serviceUid; }

        String podRegex() { return String.join("|", pods); }

        String toPromqlMatcher() {
            return switch (scope) {
                case CONTAINER -> "{" + namespaceLabel + "=\"" + namespace + "\",pod=~\"" + podRegex()
                        + "\",container=\"" + container + "\"}";
                case POD -> "{" + namespaceLabel + "=\"" + namespace + "\",pod=~\"" + podRegex() + "\"}";
                case SERVICE -> "{" + namespaceLabel + "=\"" + namespace + "\"," + serviceLabel
                        + "=\"" + serviceName + "\",pod=\"\"}";
            };
        }

        String toSeriesMatcherForMetric(String metricName) {
            String nameRegex = metricName + "|" + metricName + "_bucket";
            return switch (scope) {
                case CONTAINER -> "{__name__=~\"" + nameRegex + "\"," + namespaceLabel + "=\"" + namespace
                        + "\",pod=~\"" + podRegex() + "\",container=\"" + container + "\"}";
                case POD -> "{__name__=~\"" + nameRegex + "\"," + namespaceLabel + "=\"" + namespace
                        + "\",pod=~\"" + podRegex() + "\"}";
                case SERVICE -> "{__name__=~\"" + nameRegex + "\"," + namespaceLabel + "=\"" + namespace
                        + "\"," + serviceLabel + "=\"" + serviceName + "\",pod=\"\"}";
            };
        }

        String toPodNetworkMatcher() {
            if (scope != MetricScope.POD) {
                throw new IllegalStateException("Network matcher requires POD scope.");
            }
            return "{" + namespaceLabel + "=\"" + namespace + "\",pod=~\"" + podRegex() + "\",interface!=\"lo\"}";
        }

        String scopeDetail(String deployment, String podFilter) {
            return switch (scope) {
                case CONTAINER -> podFilter != null
                        ? namespace + "/" + podFilter + "/" + container
                        : namespace + "/" + deployment + " (" + container + ")";
                case POD -> podFilter != null
                        ? "Pod (" + namespace + "/" + podFilter + ")"
                        : "Pods in " + namespace + "/" + deployment;
                case SERVICE -> "Service (" + namespace + "/" + serviceName + ")";
            };
        }

        String serviceBindingRef() {
            return scope == MetricScope.SERVICE ? namespace + "/" + serviceName : null;
        }
    }

    private record DiscoveredDescriptor(
            String metricId,
            String metricName,
            String displayName,
            String metricType,
            String unit,
            double multiplier,
            MetricScope scope,
            String serviceName,
            String serviceUid) {}

    private record CatalogCacheKey(UUID targetId, long targetRev, long connRev, long credVer, String bindingKey, String pod) {}
    private record SeriesCacheKey(UUID targetId, long targetRev, long connRev, long credVer, String bindingKey,
                                  String metricId, String range, String pod) {}
    private record DescriptorCacheKey(UUID targetId, long targetRev, long connRev, long credVer, String bindingKey) {}
    private record Cached<T>(T value, Instant expiresAt, String namespace) {}

    private record PromMetadata(String type, String help, String unit) {}
    private record ScalarSample(Double value, Instant timestamp, String status, String reasonCode, String reason, List<String> warnings) {}
    private record K6EvidenceSnapshot(Double p95Ms, Double throughputRps, Double errorRatePct, Instant collectedAt, UUID runId) {}

    private final TargetStore targets;
    private final ConnectionStore connections;
    private final SystemInspector inspector;
    private final EndpointPolicy policy;
    private final ObjectMapper json;
    private final JdbcTemplate database;
    private final Clock clock;
    private final String namespaceLabel;
    private final String serviceLabel;
    private final Semaphore capacity = new Semaphore(6);

    private final ConcurrentHashMap<CatalogCacheKey, Cached<MetricCatalog>> catalogCache = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<CatalogCacheKey, CompletableFuture<MetricCatalog>> catalogInFlight = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<SeriesCacheKey, Cached<SeriesResponse>> seriesCache = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<SeriesCacheKey, CompletableFuture<SeriesResponse>> seriesInFlight = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<DescriptorCacheKey, Cached<Map<String, DiscoveredDescriptor>>> descriptorCache = new ConcurrentHashMap<>();

    @Autowired
    public MetricCatalogService(
            TargetStore targets,
            ConnectionStore connections,
            SystemInspector inspector,
            EndpointPolicy policy,
            ObjectMapper json,
            JdbcTemplate database,
            @Value("${platform.monitoring.namespace-label:namespace}") String namespaceLabel,
            @Value("${platform.monitoring.service-label:service}") String serviceLabel) {
        this(targets, connections, inspector, policy, json, database, Clock.systemUTC(), namespaceLabel, serviceLabel);
    }

    public MetricCatalogService(
            TargetStore targets,
            ConnectionStore connections,
            SystemInspector inspector,
            EndpointPolicy policy,
            ObjectMapper json,
            JdbcTemplate database) {
        this(targets, connections, inspector, policy, json, database, Clock.systemUTC(), "namespace", "service");
    }

    public MetricCatalogService(
            TargetStore targets,
            ConnectionStore connections,
            SystemInspector inspector,
            EndpointPolicy policy,
            ObjectMapper json,
            JdbcTemplate database,
            Clock clock) {
        this(targets, connections, inspector, policy, json, database, clock, "namespace", "service");
    }

    public MetricCatalogService(
            TargetStore targets,
            ConnectionStore connections,
            SystemInspector inspector,
            EndpointPolicy policy,
            ObjectMapper json,
            JdbcTemplate database,
            Clock clock,
            String namespaceLabel,
            String serviceLabel) {
        this.targets = targets;
        this.connections = connections;
        this.inspector = inspector;
        this.policy = policy;
        this.json = json;
        this.database = database;
        this.clock = clock;
        this.namespaceLabel = validateLabelName(namespaceLabel, "namespace");
        this.serviceLabel = validateLabelName(serviceLabel, "service");
    }

    private static String validateLabelName(String raw, String fallback) {
        String candidate = raw == null || raw.isBlank() ? fallback : raw.trim();
        if (!PROM_LABEL_NAME.matcher(candidate).matches()) {
            throw new IllegalArgumentException("Invalid Prometheus label name mapping: " + candidate);
        }
        return candidate;
    }

    public void evictTarget(UUID targetId) {
        if (targetId == null) return;
        catalogCache.keySet().removeIf(k -> targetId.equals(k.targetId()));
        seriesCache.keySet().removeIf(k -> targetId.equals(k.targetId()));
        descriptorCache.keySet().removeIf(k -> targetId.equals(k.targetId()));
    }

    public void evictNamespace(String namespace) {
        if (namespace == null || namespace.isBlank()) return;
        String ns = namespace.trim().toLowerCase(Locale.ROOT);
        catalogCache.entrySet().removeIf(e -> ns.equals(e.getValue().namespace()));
        seriesCache.entrySet().removeIf(e -> ns.equals(e.getValue().namespace()));
        descriptorCache.entrySet().removeIf(e -> ns.equals(e.getValue().namespace()));
    }

    public MetricCatalog catalog(UUID targetId, String rawPodFilter, boolean forceRefresh) {
        Target target = targets.get(targetId);
        if (target.archivedAt() != null) throw ConnectionProblem.conflict();
        String podFilter = normalizePodFilter(rawPodFilter);
        ConnectionStore.Material config = safeMaterial(targetId);
        long connRev = config == null ? 0L : config.revision();
        long credVer = config == null ? 0L : config.version();
        String bindingKey = persistedBindingKey(target);
        var cacheKey = new CatalogCacheKey(targetId, target.revision(), connRev, credVer, bindingKey,
                podFilter == null ? "" : podFilter);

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
                var effectiveKey = new CatalogCacheKey(targetId, target.revision(), built.connectionRevision(),
                        built.credentialVersion(), bindingKey, podFilter == null ? "" : podFilter);
                catalogCache.put(effectiveKey, new Cached<>(built, clock.instant().plusMillis(CATALOG_CACHE_TTL_MS), target.namespace()));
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
        String bindingKey = persistedBindingKey(target);
        var cacheKey = new SeriesCacheKey(targetId, target.revision(), connRev, credVer, bindingKey,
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
                SeriesExecution exec = executeSeriesQuery(target, config, validatedMetricId, normalizedRange, range, podFilter);
                pruneIfNeeded(seriesCache);
                var effectiveKey = new SeriesCacheKey(targetId, target.revision(), exec.connRev(), exec.credVer(),
                        bindingKey, validatedMetricId, normalizedRange, podFilter == null ? "" : podFilter);
                seriesCache.put(effectiveKey, new Cached<>(exec.response(), clock.instant().plusMillis(SERIES_CACHE_TTL_MS), target.namespace()));
                mine.complete(exec.response());
                return exec.response();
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
        List<CapabilityStatus> capabilities = new ArrayList<>();
        boolean truncated = false;

        if (config == null) {
            sources.add(new SourceStatus("kubernetes_api", "Kubernetes API", "NOT_CONFIGURED",
                    "Connect a Kubernetes cluster on this project or service to discover metrics.", null,
                    "Use Connect cluster on the Projects page to authorize read-only inspection.", "KUBERNETES_NOT_CONFIGURED"));
            sources.add(new SourceStatus("pod_metrics", "Kubernetes PodMetrics", "NOT_CONFIGURED",
                    "Requires a connected Kubernetes cluster.", null,
                    "Install Metrics Server and grant read-only metrics.k8s.io/pods access.", "KUBERNETES_NOT_CONFIGURED"));
            sources.add(new SourceStatus("prometheus", "Prometheus", "NOT_CONFIGURED",
                    "Prometheus is not configured.", null,
                    "Add a Prometheus endpoint or enable shared Kubernetes Service proxy mode in connection settings.", "PROMETHEUS_NOT_CONFIGURED"));
            addK6Metrics(target, sources, metrics);
            addUnconfiguredCapabilities(capabilities, "PROMETHEUS_NOT_CONFIGURED", "NOT_CONFIGURED",
                    "Connect a Kubernetes cluster and Prometheus endpoint to discover metrics.",
                    "Use Connect cluster on the Projects page to configure read-only inspection.");
            var bindingInfo = new ServiceBindingInfo("NOT_CONFIGURED", "KUBERNETES_NOT_CONFIGURED",
                    target.monitoringServiceName(), target.monitoringServiceUid(),
                    target.monitoringServiceName() != null && !target.monitoringServiceName().isBlank(),
                    "Connect a Kubernetes cluster to verify Service bindings.", List.of());
            return new MetricCatalog(target.id(), target.namespace(), target.deployment(), target.container(),
                    podFilter, now, 0L, 0L, List.of(), List.copyOf(sources), List.copyOf(metrics), false,
                    List.of(), bindingInfo, List.copyOf(capabilities));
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
        String kubeReasonCode = "AVAILABLE".equals(kubeCatalogStatus) ? "OK" : mapStatusToReasonCode(kubeCatalogStatus, "KUBERNETES");
        sources.add(new SourceStatus("kubernetes_api", "Kubernetes API", kubeCatalogStatus, kubeReason,
                "AVAILABLE".equals(kubeCatalogStatus) ? inspection.collectedAt() : null,
                "AVAILABLE".equals(kubeCatalogStatus) ? null : "Verify Kubernetes API connectivity and read-only RBAC for Deployments, ReplicaSets, and Pods.",
                kubeReasonCode));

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
                false, kubeReasonCode, null));
        metrics.add(new CatalogMetric(
                "k8s:desired_replicas", "kube_deployment_spec_replicas", "Desired replicas",
                "CLUSTER", "KUBERNETES_API", "Kubernetes API", "GAUGE", "pods",
                "DEPLOYMENT", target.namespace() + "/" + target.deployment(),
                "AVAILABLE".equals(kubeCatalogStatus) && workload != null && workload.desiredReplicas() != null
                        ? workload.desiredReplicas().doubleValue() : null,
                "AVAILABLE".equals(kubeCatalogStatus) ? inspection.collectedAt() : null,
                "AVAILABLE".equals(kubeCatalogStatus) && workload != null && workload.desiredReplicas() != null ? "AVAILABLE" : kubeCatalogStatus,
                "AVAILABLE".equals(kubeCatalogStatus) ? null : kubeReason,
                null, false, kubeReasonCode, null));
        metrics.add(new CatalogMetric(
                "k8s:ready_pods", "kube_pod_status_ready", "Ready pods",
                "POD", "KUBERNETES_API", "Kubernetes API", "GAUGE", "pods",
                podFilter != null ? "POD" : "DEPLOYMENT", podFilter != null ? target.namespace() + "/" + podFilter : target.namespace() + "/" + target.deployment(),
                "AVAILABLE".equals(kubeCatalogStatus)
                        ? (double) scopedPods.stream().filter(p -> Boolean.TRUE.equals(p.ready())).count() : null,
                "AVAILABLE".equals(kubeCatalogStatus) ? inspection.collectedAt() : null,
                kubeCatalogStatus,
                "AVAILABLE".equals(kubeCatalogStatus) ? null : kubeReason,
                null, false, kubeReasonCode, null));
        Double restartTotal = null;
        if ("AVAILABLE".equals(kubeCatalogStatus) && !scopedPods.isEmpty()
                && scopedPods.stream().allMatch(p -> p.restarts() != null && p.restarts() >= 0)) {
            restartTotal = scopedPods.stream().mapToDouble(p -> p.restarts()).sum();
        }
        String restartStatus = restartTotal != null ? "AVAILABLE" : ("AVAILABLE".equals(kubeCatalogStatus) ? "NO_DATA" : kubeCatalogStatus);
        metrics.add(new CatalogMetric(
                "k8s:pod_restarts", "kube_pod_container_status_restarts_total", "Container restarts",
                "POD", "KUBERNETES_API", "Kubernetes API", "COUNTER", "restarts",
                "CONTAINER", containerScopeDetail,
                restartTotal,
                restartTotal != null ? inspection.collectedAt() : null,
                restartStatus,
                restartTotal != null ? null : ("AVAILABLE".equals(kubeCatalogStatus) ? "No owned Pods found for this Deployment." : kubeReason),
                null, false, "AVAILABLE".equals(restartStatus) ? "OK" : "NO_OWNED_PODS", null));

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

        String podMetricsReasonCode = "AVAILABLE".equals(podMetricsStatus) ? "OK"
                : "STALE".equals(podMetricsStatus) ? "SAMPLE_STALE"
                : "NO_DATA".equals(podMetricsStatus) ? (anyMissing || scopedPods.isEmpty() ? "POD_METRICS_MISSING" : "NO_SERIES_FOR_SCOPE")
                : mapStatusToReasonCode(podMetricsStatus, "POD_METRICS");
        String podMetricsGuidance = "AVAILABLE".equals(podMetricsStatus) ? null
                : "Ensure Kubernetes Metrics Server is running and the inspection ServiceAccount has metrics.k8s.io/pods get/list permissions.";
        sources.add(new SourceStatus("pod_metrics", "Kubernetes PodMetrics", podMetricsStatus,
                podMetricsReason != null ? podMetricsReason : "Current selected-container CPU and memory samples.",
                oldestSample, podMetricsGuidance, podMetricsReasonCode));

        metrics.add(new CatalogMetric(
                "k8s:cpu_usage_millicores", "container_cpu_usage_millicores", "CPU usage",
                "CONTAINER", "KUBERNETES_POD_METRICS", "Kubernetes PodMetrics", "GAUGE", "mCPU",
                "CONTAINER", containerScopeDetail,
                cpuSum, oldestSample, podMetricsStatus, podMetricsReason, podMetricsGuidance, true,
                podMetricsReasonCode, null));
        metrics.add(new CatalogMetric(
                "k8s:memory_working_set_mib", "container_memory_working_set_mib", "Memory usage",
                "CONTAINER", "KUBERNETES_POD_METRICS", "Kubernetes PodMetrics", "GAUGE", "MiB",
                "CONTAINER", containerScopeDetail,
                memMiBSum, oldestSample, podMetricsStatus, podMetricsReason, podMetricsGuidance, true,
                podMetricsReasonCode, null));

        // Resolve verified Kubernetes Service binding independently of execution URL
        SystemInspector.ServiceBindingResolution bindingResolution = resolveServiceBinding(target, config);
        ServiceBindingInfo bindingInfo = toBindingInfo(target, bindingResolution);
        if ("AMBIGUOUS".equals(bindingResolution.status()) || "UID_CHANGED".equals(bindingResolution.status())) {
            warnings.add(bindingResolution.message());
        }

        // 3 & 4. Prometheus (cAdvisor disk/network + Pod-scoped and verified Service-scoped application metrics)
        ConnectionStore.Material effectiveConfig = config;
        if (config.prometheusUrl().isBlank()) {
            String msg = "Prometheus is not configured for this connection.";
            String guide = "Add a Prometheus URL (or use shared Kubernetes Service proxy mode) in project or service connection settings to discover disk, network, and application metrics.";
            sources.add(new SourceStatus("prometheus", "Prometheus", "NOT_CONFIGURED", msg, null, guide, "PROMETHEUS_NOT_CONFIGURED"));
            addMissingCadvisorMetrics(metrics, containerScopeDetail, target.namespace(), "NOT_CONFIGURED", "PROMETHEUS_NOT_CONFIGURED", msg, guide);
            addUnconfiguredCapabilities(capabilities, "PROMETHEUS_NOT_CONFIGURED", "NOT_CONFIGURED", msg, guide);
        } else if (config.prometheusUnavailable()) {
            String msg = "Prometheus credential could not be decrypted.";
            String guide = "Re-save the Prometheus credential in connection settings.";
            sources.add(new SourceStatus("prometheus", "Prometheus", "UNAVAILABLE", msg, null, guide, "PROMETHEUS_CREDENTIAL_UNAVAILABLE"));
            addMissingCadvisorMetrics(metrics, containerScopeDetail, target.namespace(), "UNAVAILABLE", "PROMETHEUS_CREDENTIAL_UNAVAILABLE", msg, guide);
            addUnconfiguredCapabilities(capabilities, "PROMETHEUS_CREDENTIAL_UNAVAILABLE", "UNAVAILABLE", msg, guide);
        } else if (scopedPodNames.isEmpty()) {
            String msg = "No inspected Pods matched this Deployment to scope Prometheus queries.";
            String guide = "Verify Kubernetes inspection is Ready and at least one Pod is running.";
            sources.add(new SourceStatus("prometheus", "Prometheus", "NO_DATA", msg, null, guide, "NO_OWNED_PODS"));
            addMissingCadvisorMetrics(metrics, containerScopeDetail, target.namespace(), "NO_DATA", "NO_OWNED_PODS", msg, guide);
            addUnconfiguredCapabilities(capabilities, "NO_OWNED_PODS", "NO_DATA", msg, guide);
        } else {
            PromDiscoveryOutcome prom = discoverPrometheusMetrics(
                    effectiveConfig, target, scopedPodNames, podFilter, containerScopeDetail, bindingResolution, now);
            if ("SHARED_KUBERNETES".equals(effectiveConfig.prometheusAuthMode())
                    && isAuthRejectedStatus(prom.sourceStatus().status())) {
                ConnectionStore.Material refreshed = reloadMaterial(target.id());
                if (hasRotatedSharedCredential(effectiveConfig, refreshed)) {
                    effectiveConfig = refreshed;
                    bindingResolution = resolveServiceBinding(target, effectiveConfig);
                    bindingInfo = toBindingInfo(target, bindingResolution);
                    prom = discoverPrometheusMetrics(
                            effectiveConfig, target, scopedPodNames, podFilter, containerScopeDetail, bindingResolution, now);
                }
            }
            sources.add(prom.sourceStatus());
            metrics.addAll(prom.metrics());
            warnings.addAll(prom.warnings());
            capabilities.addAll(prom.capabilities());
            truncated = prom.truncated();

            // Persist discovered descriptors from full owned-Pod discovery for consistent chart scope resolution
            if (podFilter == null && !prom.descriptors().isEmpty()) {
                var descKey = new DescriptorCacheKey(target.id(), target.revision(), effectiveConfig.revision(),
                        effectiveConfig.version(), persistedBindingKey(target));
                pruneIfNeeded(descriptorCache);
                descriptorCache.put(descKey, new Cached<>(
                        Map.copyOf(prom.descriptors()),
                        clock.instant().plusMillis(DESCRIPTOR_CACHE_TTL_MS),
                        target.namespace()));
            }
        }

        // 5. k6 Load test results
        addK6Metrics(target, sources, metrics);

        return new MetricCatalog(
                target.id(), target.namespace(), target.deployment(), target.container(),
                podFilter, now, effectiveConfig.revision(), effectiveConfig.version(),
                ownedPodNames, List.copyOf(sources), List.copyOf(metrics),
                truncated, List.copyOf(warnings), bindingInfo, List.copyOf(capabilities));
    }

    private record PromDiscoveryOutcome(
            SourceStatus sourceStatus,
            List<CatalogMetric> metrics,
            boolean truncated,
            List<String> warnings,
            List<CapabilityStatus> capabilities,
            Map<String, DiscoveredDescriptor> descriptors) {}

    private record SeriesScanResult(
            Set<String> rawMetricNames,
            boolean truncated,
            boolean authRejected,
            Integer httpStatus,
            List<String> warnings) {}

    private record DiscoveredFamily(
            String name,
            String type,
            String unit,
            String help,
            double multiplier,
            MetricScope scope) {}

    private PromDiscoveryOutcome discoverPrometheusMetrics(
            ConnectionStore.Material config,
            Target target,
            List<String> scopedPodNames,
            String podFilter,
            String containerScopeDetail,
            SystemInspector.ServiceBindingResolution bindingResolution,
            Instant now) {
        String base = sanitizePrometheusBase(config.prometheusUrl());
        List<CatalogMetric> metrics = new ArrayList<>();
        List<String> warnings = new ArrayList<>();
        List<CapabilityStatus> capabilities = new ArrayList<>();
        Map<String, DiscoveredDescriptor> descriptors = new LinkedHashMap<>();
        boolean truncated = false;
        String ns = target.namespace();
        String container = target.container();

        ScopedSelector containerSelector = ScopedSelector.forContainer(ns, container, scopedPodNames, namespaceLabel);
        ScopedSelector podSelector = ScopedSelector.forPods(ns, scopedPodNames, namespaceLabel);
        ScopedSelector serviceSelector = bindingResolution.isVerified()
                ? ScopedSelector.forService(ns, bindingResolution.verified(), namespaceLabel, serviceLabel)
                : null;

        String podScopeDetail = podFilter != null
                ? "Pod-level (" + ns + "/" + podFilter + ")"
                : "Pod-level network across owned Pods in " + ns + "/" + target.deployment();

        try (var transport = new ReadOnlyHttp(policy, base, config.prometheusCa(), config.prometheusToken(), true)) {
            var ready = transport.get(base + "/-/ready");
            if (ready.status() != 200) {
                String status = mapHttpStatus(ready.status(), config.prometheusToken());
                String reasonCode = (ready.status() == 401 || ready.status() == 403)
                        ? "PROMETHEUS_AUTH_REJECTED" : "PROMETHEUS_UNAVAILABLE";
                String reason = httpReason(ready.status(), "Prometheus", config.prometheusToken());
                String guide = ready.status() == 401 || ready.status() == 403
                        ? "Refresh the Prometheus bearer token (or enable shared Kubernetes Service proxy auth) in connection settings."
                        : "Verify the Prometheus endpoint is reachable and healthy.";
                addMissingCadvisorMetrics(metrics, containerScopeDetail, podScopeDetail, status, reasonCode, reason, guide);
                addUnconfiguredCapabilities(capabilities, reasonCode, status, reason, guide);
                return new PromDiscoveryOutcome(
                        new SourceStatus("prometheus", "Prometheus", status, reason, null, guide, reasonCode),
                        metrics, false, warnings, capabilities, descriptors);
            }

            // 3. cAdvisor disk, network, and continuous CPU/memory history capabilities (independent)
            ScalarSample disk = queryInstantScalar(transport, base, buildCadvisorDiskPromql(containerSelector), now);
            ScalarSample netRx = queryInstantScalar(transport, base, buildCadvisorNetworkRxPromql(podSelector), now);
            ScalarSample netTx = queryInstantScalar(transport, base, buildCadvisorNetworkTxPromql(podSelector), now);
            ScalarSample resourceHistoryProbe = queryInstantScalar(transport, base, buildCadvisorResourceHistoryProbePromql(containerSelector), now);
            collectWarnings(warnings, disk.warnings());
            collectWarnings(warnings, netRx.warnings());
            collectWarnings(warnings, netTx.warnings());
            collectWarnings(warnings, resourceHistoryProbe.warnings());

            if ("FORBIDDEN".equals(disk.status()) || "FORBIDDEN".equals(netRx.status())
                    || "FORBIDDEN".equals(netTx.status()) || "FORBIDDEN".equals(resourceHistoryProbe.status())) {
                String authReason = Objects.requireNonNullElse(disk.reason(), "Prometheus rejected query authentication.");
                String authGuide = "Refresh the Prometheus bearer token (or verify shared Kubernetes services/proxy RBAC).";
                addMissingCadvisorMetrics(metrics, containerScopeDetail, podScopeDetail, "FORBIDDEN", "PROMETHEUS_AUTH_REJECTED", authReason, authGuide);
                addUnconfiguredCapabilities(capabilities, "PROMETHEUS_AUTH_REJECTED", "FORBIDDEN", authReason, authGuide);
                return new PromDiscoveryOutcome(
                        new SourceStatus("prometheus", "Prometheus", "FORBIDDEN", authReason, null, authGuide, "PROMETHEUS_AUTH_REJECTED"),
                        metrics, false, warnings, capabilities, descriptors);
            }

            String cadvisorGuide = "Configure kubelet /metrics/cadvisor scraping in Prometheus (series container_fs_usage_bytes, container_network_receive_bytes_total, container_network_transmit_bytes_total). Loadpilot does not fabricate disk or network values from PodMetrics.";
            String diskReasonCode = cadvisorReasonCode(disk);
            String netRxReasonCode = cadvisorReasonCode(netRx);
            String netTxReasonCode = cadvisorReasonCode(netTx);
            String diskReason = cadvisorReasonMessage(disk, "container_fs_usage_bytes", containerScopeDetail);
            String netRxReason = cadvisorReasonMessage(netRx, "container_network_receive_bytes_total", podScopeDetail);
            String netTxReason = cadvisorReasonMessage(netTx, "container_network_transmit_bytes_total", podScopeDetail);

            metrics.add(new CatalogMetric(
                    "prom:container_fs_usage_bytes", "container_fs_usage_bytes", "Disk usage",
                    "CONTAINER", "PROMETHEUS_CADVISOR", "Prometheus (cAdvisor)", "GAUGE", "MiB",
                    "CONTAINER", containerScopeDetail,
                    disk.value() == null ? null : disk.value() / BYTES_PER_MIB,
                    disk.timestamp(), disk.status(),
                    "AVAILABLE".equals(disk.status()) ? null : diskReason,
                    "AVAILABLE".equals(disk.status()) ? null : cadvisorGuide,
                    true, diskReasonCode, null));
            metrics.add(new CatalogMetric(
                    "prom:container_network_receive_bytes_total", "container_network_receive_bytes_total", "Network receive rate",
                    "POD", "PROMETHEUS_CADVISOR", "Prometheus (cAdvisor)", "COUNTER", "KiB/s",
                    "POD", podScopeDetail,
                    netRx.value() == null ? null : netRx.value() / BYTES_PER_KIB,
                    netRx.timestamp(), netRx.status(),
                    "AVAILABLE".equals(netRx.status()) ? null : netRxReason,
                    "AVAILABLE".equals(netRx.status()) ? null : cadvisorGuide,
                    true, netRxReasonCode, null));
            metrics.add(new CatalogMetric(
                    "prom:container_network_transmit_bytes_total", "container_network_transmit_bytes_total", "Network transmit rate",
                    "POD", "PROMETHEUS_CADVISOR", "Prometheus (cAdvisor)", "COUNTER", "KiB/s",
                    "POD", podScopeDetail,
                    netTx.value() == null ? null : netTx.value() / BYTES_PER_KIB,
                    netTx.timestamp(), netTx.status(),
                    "AVAILABLE".equals(netTx.status()) ? null : netTxReason,
                    "AVAILABLE".equals(netTx.status()) ? null : cadvisorGuide,
                    true, netTxReasonCode, null));

            capabilities.add(new CapabilityStatus(
                    "filesystem", "Container filesystem", disk.status(), diskReasonCode,
                    "AVAILABLE".equals(disk.status()) ? "Live container filesystem usage from Prometheus cAdvisor." : diskReason,
                    "CONTAINER", disk.timestamp(), "AVAILABLE".equals(disk.status()) ? null : cadvisorGuide));
            capabilities.add(new CapabilityStatus(
                    "network_receive", "Pod network receive", netRx.status(), netRxReasonCode,
                    "AVAILABLE".equals(netRx.status()) ? "Live Pod network receive throughput from Prometheus cAdvisor." : netRxReason,
                    "POD", netRx.timestamp(), "AVAILABLE".equals(netRx.status()) ? null : cadvisorGuide));
            capabilities.add(new CapabilityStatus(
                    "network_transmit", "Pod network transmit", netTx.status(), netTxReasonCode,
                    "AVAILABLE".equals(netTx.status()) ? "Live Pod network transmit throughput from Prometheus cAdvisor." : netTxReason,
                    "POD", netTx.timestamp(), "AVAILABLE".equals(netTx.status()) ? null : cadvisorGuide));

            String historyReasonCode = cadvisorReasonCode(resourceHistoryProbe);
            String historyReason = "AVAILABLE".equals(resourceHistoryProbe.status())
                    ? "Continuous Prometheus cAdvisor CPU/memory history is available."
                    : "STALE".equals(resourceHistoryProbe.status())
                            ? staleReason("cAdvisor CPU/memory series", resourceHistoryProbe.timestamp())
                            : "Continuous Prometheus cAdvisor CPU/memory history is unavailable; current CPU/memory snapshots remain available from Kubernetes PodMetrics.";
            capabilities.add(new CapabilityStatus(
                    "resource_history", "Continuous CPU/memory history", resourceHistoryProbe.status(), historyReasonCode,
                    historyReason, "CONTAINER", resourceHistoryProbe.timestamp(),
                    "AVAILABLE".equals(resourceHistoryProbe.status()) ? null : cadvisorGuide));

            // 4. Discover application metrics strictly within authorized Pod scope AND verified Service scope
            long endSec = now.getEpochSecond();
            long startSec = now.minus(Duration.ofMinutes(15)).getEpochSecond();

            SeriesScanResult podScan = scanSeriesForScope(transport, base, podSelector, scopedPodNames, startSec, endSec);
            collectWarnings(warnings, podScan.warnings());
            truncated = truncated || podScan.truncated();
            if (podScan.authRejected()) {
                String authReason = httpReason(podScan.httpStatus(), "Prometheus series API", config.prometheusToken());
                String authGuide = "Refresh the Prometheus bearer token (or verify shared Kubernetes services/proxy RBAC).";
                return new PromDiscoveryOutcome(
                        new SourceStatus("prometheus", "Prometheus", "FORBIDDEN", authReason, null, authGuide, "PROMETHEUS_AUTH_REJECTED"),
                        metrics, truncated, warnings, capabilities, descriptors);
            }

            SeriesScanResult serviceScan = null;
            if (serviceSelector != null) {
                serviceScan = scanSeriesForScope(transport, base, serviceSelector, List.of(), startSec, endSec);
                collectWarnings(warnings, serviceScan.warnings());
                truncated = truncated || serviceScan.truncated();
                if (serviceScan.authRejected()) {
                    String authReason = httpReason(serviceScan.httpStatus(), "Prometheus series API", config.prometheusToken());
                    String authGuide = "Refresh the Prometheus bearer token (or verify shared Kubernetes services/proxy RBAC).";
                    return new PromDiscoveryOutcome(
                            new SourceStatus("prometheus", "Prometheus", "FORBIDDEN", authReason, null, authGuide, "PROMETHEUS_AUTH_REJECTED"),
                            metrics, truncated, warnings, capabilities, descriptors);
                }
            }

            // Optional metadata enrichment (type, help, unit)
            Map<String, PromMetadata> metadata = fetchMetadata(transport, base);

            List<DiscoveredFamily> podFamilies = groupMetricFamilies(podScan.rawMetricNames(), metadata, MetricScope.POD);
            List<DiscoveredFamily> serviceFamilies = serviceScan == null
                    ? List.of()
                    : groupMetricFamilies(serviceScan.rawMetricNames(), metadata, MetricScope.SERVICE);

            // Merge without double-counting: prefer Pod-scoped representation when a metric exists in both layouts
            Map<String, DiscoveredFamily> mergedByName = new LinkedHashMap<>();
            for (var fam : podFamilies) {
                mergedByName.put(fam.name(), fam);
            }
            for (var fam : serviceFamilies) {
                mergedByName.putIfAbsent(fam.name(), fam);
            }
            List<DiscoveredFamily> families = new ArrayList<>(mergedByName.values());
            if (families.size() > MAX_DISCOVERED_APP_METRICS) {
                truncated = true;
                warnings.add("Metric catalog capped at " + MAX_DISCOVERED_APP_METRICS
                        + " application metric families (discovered " + families.size() + ").");
                families = families.subList(0, MAX_DISCOVERED_APP_METRICS);
            }

            Instant latestSampleAt = maxInstant(disk.timestamp(), netRx.timestamp(), netTx.timestamp());
            Instant latestAppSampleAt = null;
            int liveAppCount = 0;
            int staleAppCount = 0;
            int serviceScopedCount = 0;
            int podScopedCount = 0;
            int scopeUnavailableCount = 0;

            for (var family : families) {
                String metricId = "prom:" + family.name();
                String displayName = humanizeMetricName(family.name(), family.type());
                ScopedSelector activeSelector = family.scope() == MetricScope.SERVICE ? serviceSelector : podSelector;
                descriptors.put(metricId, new DiscoveredDescriptor(
                        metricId, family.name(), displayName, family.type(), family.unit(), family.multiplier(),
                        family.scope(),
                        family.scope() == MetricScope.SERVICE ? serviceSelector.serviceName() : null,
                        family.scope() == MetricScope.SERVICE ? serviceSelector.serviceUid() : null));

                if (family.scope() == MetricScope.SERVICE) {
                    serviceScopedCount++;
                    if (podFilter != null) {
                        // PROM-08: Never display Service aggregate as an individual Pod value!
                        scopeUnavailableCount++;
                        metrics.add(new CatalogMetric(
                                metricId, family.name(), displayName, "APPLICATION",
                                "PROMETHEUS_APPLICATION", "Prometheus", family.type(), family.unit(),
                                "SERVICE", activeSelector.scopeDetail(target.deployment(), null),
                                null, null, "SCOPE_UNAVAILABLE",
                                "Scraped at Service scope (" + ns + "/" + serviceSelector.serviceName()
                                        + ") without a pod label; cannot be filtered to Pod " + podFilter + ".",
                                "Switch the Pod filter to All owned Pods to view Service-level telemetry, or enable Pod-level scraping in Prometheus.",
                                true, "SERVICE_SCOPE_ONLY", activeSelector.serviceBindingRef()));
                        continue;
                    }
                } else {
                    podScopedCount++;
                }

                String expr = buildInstantPromql(family.name(), family.type(), family.unit(), activeSelector);
                ScalarSample sample = queryInstantScalar(transport, base, expr, now);
                collectWarnings(warnings, sample.warnings());
                Double value = sample.value();
                if (value != null && family.multiplier() != 1.0) {
                    value = value * family.multiplier();
                }
                if (sample.timestamp() != null) {
                    latestSampleAt = maxInstant(latestSampleAt, sample.timestamp());
                    latestAppSampleAt = maxInstant(latestAppSampleAt, sample.timestamp());
                }
                if ("AVAILABLE".equals(sample.status())) liveAppCount++;
                else if ("STALE".equals(sample.status())) staleAppCount++;

                String sampleReason = "AVAILABLE".equals(sample.status()) ? null
                        : "STALE".equals(sample.status())
                                ? staleReason(family.name(), sample.timestamp())
                                : sample.reason();
                metrics.add(new CatalogMetric(
                        metricId,
                        family.name(),
                        displayName,
                        "APPLICATION",
                        "PROMETHEUS_APPLICATION",
                        "Prometheus",
                        family.type(),
                        family.unit(),
                        activeSelector.scope().name(),
                        activeSelector.scopeDetail(target.deployment(), podFilter),
                        value,
                        sample.timestamp(),
                        sample.status(),
                        sampleReason,
                        "AVAILABLE".equals(sample.status()) ? null : "Verify this metric is actively scraped by Prometheus in namespace " + ns + ".",
                        true,
                        sample.reasonCode(),
                        activeSelector.serviceBindingRef()));
            }

            // Independent application_metrics capability summary
            CapabilityStatus appCapability;
            if (liveAppCount > 0) {
                String scopeSummary = (podScopedCount > 0 && serviceScopedCount > 0) ? "POD,SERVICE"
                        : serviceScopedCount > 0 ? "SERVICE" : "POD";
                String detail = serviceScopedCount > 0 && podScopedCount > 0
                        ? "Live application metrics discovered across Pod (" + podScopedCount + ") and verified Service (" + serviceScopedCount + " · " + ns + "/" + serviceSelector.serviceName() + ") scopes."
                        : serviceScopedCount > 0
                                ? "Live application metrics discovered via verified Kubernetes Service " + ns + "/" + serviceSelector.serviceName() + " (" + liveAppCount + " active)."
                                : "Live application metrics discovered across owned Pods (" + liveAppCount + " active).";
                appCapability = new CapabilityStatus("application_metrics", "Application metrics",
                        "AVAILABLE", "OK", detail, scopeSummary, latestAppSampleAt, null);
            } else if (scopeUnavailableCount > 0) {
                appCapability = new CapabilityStatus("application_metrics", "Application metrics",
                        "SCOPE_UNAVAILABLE", "SERVICE_SCOPE_ONLY",
                        "Discovered " + scopeUnavailableCount + " Service-scoped metric(s) on " + ns + "/" + serviceSelector.serviceName()
                                + " that cannot be attributed to Pod " + podFilter + ".",
                        "SERVICE", null, "Select All owned Pods to view Service-scoped telemetry.");
            } else if (staleAppCount > 0) {
                appCapability = new CapabilityStatus("application_metrics", "Application metrics",
                        "STALE", "SAMPLE_STALE",
                        staleReason("Application metrics", latestAppSampleAt),
                        serviceScopedCount > 0 ? "SERVICE" : "POD", latestAppSampleAt,
                        "Verify Prometheus scrape targets are healthy and scraping within the last 120 seconds.");
            } else if ("AMBIGUOUS".equals(bindingResolution.status()) || "UID_CHANGED".equals(bindingResolution.status())) {
                appCapability = new CapabilityStatus("application_metrics", "Application metrics",
                        "SCOPE_UNAVAILABLE", bindingResolution.reasonCode(), bindingResolution.message(),
                        "SERVICE", null, "Select or re-verify the Kubernetes Service binding in the metrics header.");
            } else {
                String noAppReason = serviceSelector != null
                        ? "No active application series matched owned Pods or verified Service " + ns + "/" + serviceSelector.serviceName() + "."
                        : "No active application series matched owned Pods in namespace=\"" + ns + "\"; " + bindingResolution.message();
                appCapability = new CapabilityStatus("application_metrics", "Application metrics",
                        "NO_DATA", "NO_SERIES_FOR_SCOPE", noAppReason,
                        serviceSelector != null ? "POD,SERVICE" : "POD", null,
                        "Expose /actuator/prometheus or /metrics and configure Prometheus scraping with authorized namespace and Pod or Service labels.");
            }
            capabilities.add(appCapability);

            boolean anyPromAvailable = metrics.stream().anyMatch(m -> "AVAILABLE".equals(m.status()));
            String overallStatus = anyPromAvailable ? "AVAILABLE"
                    : (staleAppCount > 0 || "STALE".equals(disk.status()) || "STALE".equals(netRx.status()) || "STALE".equals(netTx.status()))
                            ? "STALE"
                            : "NO_DATA";
            String overallReasonCode = anyPromAvailable ? "OK"
                    : "STALE".equals(overallStatus) ? "SAMPLE_STALE"
                    : ("AMBIGUOUS".equals(bindingResolution.status()) || "UID_CHANGED".equals(bindingResolution.status()))
                            ? bindingResolution.reasonCode()
                            : "NO_SERIES_FOR_SCOPE";
            String overallReason;
            if (anyPromAvailable) {
                if (serviceScopedCount > 0 && podScopedCount == 0) {
                    overallReason = "Prometheus connected; discovered " + families.size()
                            + " Service-scoped application metric family(ies) on " + ns + "/" + serviceSelector.serviceName() + ".";
                } else if (serviceScopedCount > 0) {
                    overallReason = "Prometheus connected; discovered " + families.size()
                            + " application metric family(ies) across Pod and Service scopes.";
                } else {
                    overallReason = "Prometheus connected; discovered " + families.size() + " application metric family(ies).";
                }
            } else if ("AMBIGUOUS".equals(bindingResolution.status()) || "UID_CHANGED".equals(bindingResolution.status())) {
                overallReason = bindingResolution.message();
            } else {
                overallReason = "Prometheus API is Ready, but no active series matched authorized Pod or Service scopes in namespace=\"" + ns + "\".";
            }
            String overallGuide = anyPromAvailable ? null
                    : "Expose a /metrics endpoint on your service and configure Prometheus scraping (or kubelet/cAdvisor for disk and network).";

            return new PromDiscoveryOutcome(
                    new SourceStatus("prometheus", "Prometheus", overallStatus, overallReason, latestSampleAt, overallGuide, overallReasonCode),
                    metrics, truncated, warnings, capabilities, descriptors);
        } catch (Exception error) {
            String status = mapExceptionToStatus(error);
            String reasonCode = "FORBIDDEN".equals(status) ? "PROMETHEUS_AUTH_REJECTED" : "PROMETHEUS_UNAVAILABLE";
            String reason = "Prometheus query failed (" + status.toLowerCase(Locale.ROOT).replace('_', ' ') + ").";
            String guide = "Check Prometheus URL, TLS CA, and network connectivity from Loadpilot.";
            addMissingCadvisorMetrics(metrics, containerScopeDetail, podScopeDetail, status, reasonCode, reason, guide);
            addUnconfiguredCapabilities(capabilities, reasonCode, status, reason, guide);
            return new PromDiscoveryOutcome(
                    new SourceStatus("prometheus", "Prometheus", status, reason, null, guide, reasonCode),
                    metrics, false, warnings, capabilities, descriptors);
        }
    }

    private SeriesScanResult scanSeriesForScope(
            ReadOnlyHttp transport,
            String base,
            ScopedSelector selector,
            List<String> allowedPods,
            long startSec,
            long endSec) throws IOException {
        return scanSeriesWithMatcher(transport, base, selector.toPromqlMatcher(), selector, allowedPods, startSec, endSec, MAX_SERIES_SCAN_LIMIT);
    }

    private SeriesScanResult scanSeriesWithMatcher(
            ReadOnlyHttp transport,
            String base,
            String matcher,
            ScopedSelector selector,
            List<String> allowedPods,
            long startSec,
            long endSec,
            int maxLimit) throws IOException {
        String seriesUrl = base + "/api/v1/series?match[]=" + urlEncode(matcher)
                + "&start=" + startSec + "&end=" + endSec + "&limit=" + (maxLimit + 1);
        var seriesResp = transport.get(seriesUrl);
        if (seriesResp.status() == 401 || seriesResp.status() == 403) {
            return new SeriesScanResult(Set.of(), false, true, seriesResp.status(), List.of());
        }
        Set<String> rawMetricNames = new TreeSet<>();
        List<String> warnings = new ArrayList<>();
        boolean truncated = false;
        if (seriesResp.status() == 200) {
            JsonNode root = json.readTree(seriesResp.body());
            collectJsonWarnings(warnings, root.path("warnings"));
            if ("success".equals(root.path("status").asText()) && root.path("data").isArray()) {
                JsonNode arr = root.path("data");
                if (arr.size() > maxLimit) {
                    truncated = true;
                    warnings.add("Prometheus series discovery exceeded " + maxLimit + " series and was truncated.");
                }
                int count = 0;
                for (JsonNode entry : arr) {
                    if (++count > maxLimit) break;
                    if (!matchesAuthorizedScope(entry, selector, allowedPods)) continue;
                    String name = entry.path("__name__").asText("");
                    if (PROM_METRIC_NAME.matcher(name).matches() && !EXCLUDED_APP_METRICS.contains(name)
                            && !name.startsWith("container_") && !name.startsWith("ALERTS")) {
                        rawMetricNames.add(name);
                    }
                }
            }
        }
        return new SeriesScanResult(rawMetricNames, truncated, false, seriesResp.status(), warnings);
    }

    private static boolean matchesAuthorizedScope(JsonNode entry, ScopedSelector selector, List<String> allowedPods) {
        String seriesNs = entry.path(selector.namespaceLabel()).asText("");
        if (!selector.namespace().equals(seriesNs)) return false;
        return switch (selector.scope()) {
            case POD, CONTAINER -> {
                String seriesPod = entry.path("pod").asText("");
                yield !seriesPod.isEmpty() && allowedPods.contains(seriesPod);
            }
            case SERVICE -> {
                String seriesSvc = entry.path(selector.serviceLabel()).asText("");
                String seriesPod = entry.path("pod").asText("");
                yield selector.serviceName().equals(seriesSvc) && seriesPod.isEmpty();
            }
        };
    }

    private static List<DiscoveredFamily> groupMetricFamilies(
            Set<String> rawMetricNames, Map<String, PromMetadata> metadata, MetricScope scope) {
        Set<String> histogramBases = new TreeSet<>();
        for (String name : rawMetricNames) {
            if (name.endsWith("_bucket")) {
                String baseName = name.substring(0, name.length() - "_bucket".length());
                if (PROM_METRIC_NAME.matcher(baseName).matches()) histogramBases.add(baseName);
            }
        }
        List<DiscoveredFamily> families = new ArrayList<>();
        for (String baseName : histogramBases) {
            PromMetadata meta = metadata.get(baseName);
            String unit = inferUnit(baseName, meta == null ? "" : meta.unit(), true);
            double mult = ("ms".equals(unit) && baseName.endsWith("_seconds")) ? 1000.0 : 1.0;
            families.add(new DiscoveredFamily(baseName, "HISTOGRAM", unit, meta == null ? "" : meta.help(), mult, scope));
        }
        for (String name : rawMetricNames) {
            if (isHistogramComponent(name, histogramBases)) continue;
            PromMetadata meta = metadata.get(name);
            String type = inferMetricType(name, meta == null ? "" : meta.type());
            String unit = inferUnit(name, meta == null ? "" : meta.unit(), false);
            families.add(new DiscoveredFamily(name, type, unit, meta == null ? "" : meta.help(), 1.0, scope));
        }
        return families;
    }

    private record SeriesExecution(SeriesResponse response, long connRev, long credVer) {}

    private SeriesExecution executeSeriesQuery(
            Target target,
            ConnectionStore.Material config,
            String metricId,
            String rangeName,
            RangeSpec range,
            String podFilter) {
        Instant end = clock.instant();
        Instant start = end.minus(range.duration());
        if (config == null) {
            return new SeriesExecution(emptySeries(target.id(), metricId, metricId, metricId, "", "KUBERNETES_API", "Not connected",
                    "CONTAINER", target.namespace() + "/" + target.deployment(), rangeName, range.stepSeconds(),
                    start, end, end, "NOT_CONFIGURED", "KUBERNETES_NOT_CONFIGURED",
                    "Connect a Kubernetes cluster to query metric history.", null), 0L, 0L);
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
        String ns = target.namespace();
        String container = target.container();
        String containerScope = podFilter != null ? ns + "/" + podFilter + "/" + container : ns + "/" + target.deployment() + " (" + container + ")";
        String podScope = podFilter != null ? "Pod-level (" + ns + "/" + podFilter + ")" : "Pod-level network (" + ns + "/" + target.deployment() + ")";

        // Resource & built-in metric queries
        if ("k8s:cpu_usage_millicores".equals(metricId)
                || "k8s:memory_working_set_mib".equals(metricId)
                || "prom:container_fs_usage_bytes".equals(metricId)
                || "prom:container_network_receive_bytes_total".equals(metricId)
                || "prom:container_network_transmit_bytes_total".equals(metricId)) {
            return executeBuiltInResourceSeries(
                    target, config, inspection, ownedPods, scopedPods, podFilter,
                    metricId, rangeName, range, start, end, containerScope, podScope);
        }

        if (!metricId.startsWith("prom:")) {
            return new SeriesExecution(emptySeries(target.id(), metricId, metricId, metricId, "", "KUBERNETES_API", "Kubernetes API",
                    podFilter != null ? "POD" : "DEPLOYMENT", podFilter != null ? ns + "/" + podFilter : ns + "/" + target.deployment(),
                    rangeName, range.stepSeconds(), start, end, end,
                    "NO_DATA", "HISTORY_NOT_SUPPORTED", "Historical range queries are not available for this metric.", null),
                    config.revision(), config.version());
        }

        String metricName = metricId.substring("prom:".length());
        if (config.prometheusUrl().isBlank()) {
            return new SeriesExecution(emptySeries(target.id(), metricId, metricName, humanizeMetricName(metricName, inferMetricType(metricName, "")),
                    inferUnit(metricName, "", false), "PROMETHEUS_APPLICATION", "Prometheus",
                    podFilter != null ? "POD" : "POD", podFilter != null ? ns + "/" + podFilter : ns + "/" + target.deployment(),
                    rangeName, range.stepSeconds(), start, end, end,
                    "NOT_CONFIGURED", "PROMETHEUS_NOT_CONFIGURED",
                    "Configure Prometheus in connection settings to query historical charts.", null),
                    config.revision(), config.version());
        }
        if (config.prometheusUnavailable()) {
            return new SeriesExecution(emptySeries(target.id(), metricId, metricName, humanizeMetricName(metricName, inferMetricType(metricName, "")),
                    inferUnit(metricName, "", false), "PROMETHEUS_APPLICATION", "Prometheus",
                    "POD", ns + "/" + target.deployment(), rangeName, range.stepSeconds(), start, end, end,
                    "UNAVAILABLE", "PROMETHEUS_CREDENTIAL_UNAVAILABLE",
                    "Prometheus credential could not be decrypted.", null),
                    config.revision(), config.version());
        }
        if (ownedPods.isEmpty()) {
            return new SeriesExecution(emptySeries(target.id(), metricId, metricName, humanizeMetricName(metricName, inferMetricType(metricName, "")),
                    inferUnit(metricName, "", false), "PROMETHEUS_APPLICATION", "Prometheus",
                    "POD", ns + "/" + target.deployment(), rangeName, range.stepSeconds(), start, end, end,
                    "NO_DATA", "NO_OWNED_PODS",
                    "No inspected Pods matched this Deployment to scope Prometheus queries.", null),
                    config.revision(), config.version());
        }

        ConnectionStore.Material effectiveConfig = config;
        SystemInspector.ServiceBindingResolution bindingResolution = resolveServiceBinding(target, effectiveConfig);
        SeriesResponse response = executeApplicationSeriesAgainstPrometheus(
                effectiveConfig, target, metricId, metricName, ownedPods, scopedPods, podFilter,
                bindingResolution, rangeName, range, start, end);
        if ("SHARED_KUBERNETES".equals(effectiveConfig.prometheusAuthMode())
                && isAuthRejectedStatus(response.status())) {
            ConnectionStore.Material refreshed = reloadMaterial(target.id());
            if (hasRotatedSharedCredential(effectiveConfig, refreshed)) {
                effectiveConfig = refreshed;
                bindingResolution = resolveServiceBinding(target, effectiveConfig);
                response = executeApplicationSeriesAgainstPrometheus(
                        effectiveConfig, target, metricId, metricName, ownedPods, scopedPods, podFilter,
                        bindingResolution, rangeName, range, start, end);
            }
        }
        return new SeriesExecution(response, effectiveConfig.revision(), effectiveConfig.version());
    }

    private SeriesExecution executeBuiltInResourceSeries(
            Target target, ConnectionStore.Material config, Inspection inspection,
            List<String> ownedPods, List<String> scopedPods, String podFilter,
            String metricId, String rangeName, RangeSpec range, Instant start, Instant end,
            String containerScope, String podScope) {
        String ns = target.namespace();
        String container = target.container();
        String metricName;
        String displayName;
        String unit;
        String scope;
        String scopeDetail;
        double multiplier = 1.0;
        boolean allowResourceFallback = false;
        String promql = null;

        ScopedSelector containerSelector = scopedPods.isEmpty() ? null
                : ScopedSelector.forContainer(ns, container, scopedPods, namespaceLabel);
        ScopedSelector podSelector = scopedPods.isEmpty() ? null
                : ScopedSelector.forPods(ns, scopedPods, namespaceLabel);

        switch (metricId) {
            case "k8s:cpu_usage_millicores" -> {
                metricName = "container_cpu_usage_millicores";
                displayName = "CPU usage";
                unit = "mCPU";
                scope = "CONTAINER";
                scopeDetail = containerScope;
                promql = containerSelector == null ? null : buildCadvisorCpuRangePromql(containerSelector);
                allowResourceFallback = true;
            }
            case "k8s:memory_working_set_mib" -> {
                metricName = "container_memory_working_set_mib";
                displayName = "Memory usage";
                unit = "MiB";
                scope = "CONTAINER";
                scopeDetail = containerScope;
                promql = containerSelector == null ? null : buildCadvisorMemoryRangePromql(containerSelector);
                allowResourceFallback = true;
            }
            case "prom:container_fs_usage_bytes" -> {
                metricName = "container_fs_usage_bytes";
                displayName = "Disk usage";
                unit = "MiB";
                scope = "CONTAINER";
                scopeDetail = containerScope;
                promql = containerSelector == null ? null : buildCadvisorDiskPromql(containerSelector);
                multiplier = 1.0 / BYTES_PER_MIB;
            }
            case "prom:container_network_receive_bytes_total" -> {
                metricName = "container_network_receive_bytes_total";
                displayName = "Network receive rate";
                unit = "KiB/s";
                scope = "POD";
                scopeDetail = podScope;
                promql = podSelector == null ? null : buildCadvisorNetworkRxPromql(podSelector);
                multiplier = 1.0 / BYTES_PER_KIB;
            }
            default -> {
                metricName = "container_network_transmit_bytes_total";
                displayName = "Network transmit rate";
                unit = "KiB/s";
                scope = "POD";
                scopeDetail = podScope;
                promql = podSelector == null ? null : buildCadvisorNetworkTxPromql(podSelector);
                multiplier = 1.0 / BYTES_PER_KIB;
            }
        }

        ConnectionStore.Material effectiveConfig = config;
        if (promql != null && !config.prometheusUrl().isBlank() && !config.prometheusUnavailable()) {
            SeriesResponse promSeries = executeSeriesAgainstPrometheus(
                    effectiveConfig, target, metricId, metricName, displayName, unit,
                    "PROMETHEUS_CADVISOR", "Prometheus (cAdvisor)", scope, scopeDetail, null,
                    rangeName, range, start, end, promql, multiplier, allowResourceFallback);
            if (promSeries != null && "SHARED_KUBERNETES".equals(effectiveConfig.prometheusAuthMode())
                    && isAuthRejectedStatus(promSeries.status())) {
                ConnectionStore.Material refreshed = reloadMaterial(target.id());
                if (hasRotatedSharedCredential(effectiveConfig, refreshed)) {
                    effectiveConfig = refreshed;
                    promSeries = executeSeriesAgainstPrometheus(
                            effectiveConfig, target, metricId, metricName, displayName, unit,
                            "PROMETHEUS_CADVISOR", "Prometheus (cAdvisor)", scope, scopeDetail, null,
                            rangeName, range, start, end, promql, multiplier, allowResourceFallback);
                }
            }
            if (promSeries != null) {
                return new SeriesExecution(promSeries, effectiveConfig.revision(), effectiveConfig.version());
            }
        }

        if (allowResourceFallback) {
            boolean isCpu = "k8s:cpu_usage_millicores".equals(metricId);
            List<SeriesPoint> points = loadRecordedResourceSamples(target.id(), start, end, isCpu);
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
                return new SeriesExecution(new SeriesResponse(
                        target.id(), metricId, metricName, displayName, unit,
                        "KUBERNETES_POD_METRICS", "Kubernetes PodMetrics", scope, scopeDetail,
                        rangeName, range.stepSeconds(), start, end, end,
                        "AVAILABLE",
                        "Showing live PodMetrics and recorded run samples. Configure Prometheus with cAdvisor scraping for continuous historical charts.",
                        false, List.of(), List.copyOf(points), "OK", null),
                        effectiveConfig.revision(), effectiveConfig.version());
            }
            return new SeriesExecution(emptySeries(target.id(), metricId, metricName, displayName, unit,
                    "KUBERNETES_POD_METRICS", "Kubernetes PodMetrics", scope, scopeDetail,
                    rangeName, range.stepSeconds(), start, end, end,
                    "NO_DATA", "CADVISOR_METRICS_MISSING",
                    "No historical CPU/memory samples in this time range. Configure Prometheus with cAdvisor scraping for continuous history.", null),
                    effectiveConfig.revision(), effectiveConfig.version());
        }

        String status = config.prometheusUrl().isBlank() ? "NOT_CONFIGURED" : "NO_DATA";
        String reasonCode = config.prometheusUrl().isBlank() ? "PROMETHEUS_NOT_CONFIGURED" : "CADVISOR_METRICS_MISSING";
        String reason = config.prometheusUrl().isBlank()
                ? "Configure Prometheus in connection settings to query historical charts."
                : "No cAdvisor series (" + metricName + ") found for this target. Configure kubelet/cAdvisor scraping in Prometheus.";
        return new SeriesExecution(emptySeries(target.id(), metricId, metricName, displayName, unit,
                "PROMETHEUS_CADVISOR", "Prometheus (cAdvisor)", scope, scopeDetail,
                rangeName, range.stepSeconds(), start, end, end, status, reasonCode, reason, null),
                effectiveConfig.revision(), effectiveConfig.version());
    }

    private SeriesResponse executeApplicationSeriesAgainstPrometheus(
            ConnectionStore.Material config,
            Target target,
            String metricId,
            String metricName,
            List<String> ownedPods,
            List<String> scopedPods,
            String podFilter,
            SystemInspector.ServiceBindingResolution bindingResolution,
            String rangeName,
            RangeSpec range,
            Instant start,
            Instant end) {
        String ns = target.namespace();
        String base = sanitizePrometheusBase(config.prometheusUrl());

        // 1. Reuse cached server-side descriptor for this exact target/connection/binding revision when present
        DiscoveredDescriptor descriptor = lookupCachedDescriptor(target, config, metricId);

        // If descriptor was cached at SERVICE scope, revalidate that the current verified binding still matches!
        if (descriptor != null && descriptor.scope() == MetricScope.SERVICE) {
            if (!bindingResolution.isVerified()
                    || !Objects.equals(descriptor.serviceName(), bindingResolution.verified().name())
                    || !Objects.equals(descriptor.serviceUid(), bindingResolution.verified().uid())) {
                descriptor = null;
            }
        }

        try (var transport = new ReadOnlyHttp(policy, base, config.prometheusCa(), config.prometheusToken(), true)) {
            // 2. If not cached (cold start, eviction, or post-rotation), reconstruct descriptor strictly from authorized scopes
            if (descriptor == null) {
                var resolved = resolveSingleMetricDescriptor(
                        transport, base, target, metricId, metricName, ownedPods, bindingResolution, start, end);
                if (resolved.authRejected()) {
                    return emptySeries(target.id(), metricId, metricName,
                            humanizeMetricName(metricName, inferMetricType(metricName, "")),
                            inferUnit(metricName, "", false), "PROMETHEUS_APPLICATION", "Prometheus",
                            podFilter != null ? "POD" : "POD", podFilter != null ? ns + "/" + podFilter : ns + "/" + target.deployment(),
                            rangeName, range.stepSeconds(), start, end, end,
                            "FORBIDDEN", "PROMETHEUS_AUTH_REJECTED",
                            httpReason(resolved.httpStatus(), "Prometheus series API", config.prometheusToken()), null);
                }
                descriptor = resolved.descriptor();
            }

            if (descriptor == null) {
                boolean bindingBlocked = "AMBIGUOUS".equals(bindingResolution.status())
                        || "UID_CHANGED".equals(bindingResolution.status());
                String status = bindingBlocked ? "SCOPE_UNAVAILABLE" : "NO_DATA";
                String reasonCode = bindingBlocked ? bindingResolution.reasonCode() : "NO_SERIES_FOR_SCOPE";
                String reason = bindingBlocked
                        ? bindingResolution.message()
                        : "No matching Prometheus series found for '" + metricName + "' within this service's authorized Pod or Service scope.";
                return emptySeries(target.id(), metricId, metricName,
                        humanizeMetricName(metricName, inferMetricType(metricName, "")),
                        inferUnit(metricName, "", false), "PROMETHEUS_APPLICATION", "Prometheus",
                        bindingBlocked ? "SERVICE" : "POD",
                        podFilter != null ? "Pod (" + ns + "/" + podFilter + ")" : "Pods in " + ns + "/" + target.deployment(),
                        rangeName, range.stepSeconds(), start, end, end, status, reasonCode, reason, null);
            }

            // 3. Enforce per-Pod filter isolation on Service-only metrics (PROM-08)
            if (descriptor.scope() == MetricScope.SERVICE) {
                if (!bindingResolution.isVerified()) {
                    return emptySeries(target.id(), metricId, descriptor.metricName(), descriptor.displayName(),
                            descriptor.unit(), "PROMETHEUS_APPLICATION", "Prometheus",
                            "SERVICE", "Service (" + ns + "/" + descriptor.serviceName() + ")",
                            rangeName, range.stepSeconds(), start, end, end,
                            "SCOPE_UNAVAILABLE", bindingResolution.reasonCode(), bindingResolution.message(), null);
                }
                ScopedSelector svcSelector = ScopedSelector.forService(ns, bindingResolution.verified(), namespaceLabel, serviceLabel);
                if (podFilter != null) {
                    return emptySeries(target.id(), metricId, descriptor.metricName(), descriptor.displayName(),
                            descriptor.unit(), "PROMETHEUS_APPLICATION", "Prometheus",
                            "SERVICE", svcSelector.scopeDetail(target.deployment(), null),
                            rangeName, range.stepSeconds(), start, end, end,
                            "SCOPE_UNAVAILABLE", "SERVICE_SCOPE_ONLY",
                            "Metric '" + descriptor.metricName() + "' is scraped at Service scope (" + ns + "/"
                                    + svcSelector.serviceName() + ") without a pod label and cannot be filtered to Pod " + podFilter + ".",
                            svcSelector.serviceBindingRef());
                }
                String promql = buildRangePromql(descriptor.metricName(), descriptor.metricType(), descriptor.unit(), svcSelector);
                var promResp = executePromQueryRange(transport, base, promql, start, end, range.stepSeconds(), descriptor.multiplier());
                return new SeriesResponse(
                        target.id(), metricId, descriptor.metricName(), descriptor.displayName(), descriptor.unit(),
                        "PROMETHEUS_APPLICATION", "Prometheus",
                        "SERVICE", svcSelector.scopeDetail(target.deployment(), null),
                        rangeName, range.stepSeconds(), start, end, end,
                        promResp.status(), promResp.reason(),
                        promResp.truncated(), promResp.warnings(), promResp.points(),
                        promResp.reasonCode(), svcSelector.serviceBindingRef());
            }

            // 4. Pod-scoped application metric query
            ScopedSelector podSelector = ScopedSelector.forPods(ns, scopedPods, namespaceLabel);
            String promql = buildRangePromql(descriptor.metricName(), descriptor.metricType(), descriptor.unit(), podSelector);
            var promResp = executePromQueryRange(transport, base, promql, start, end, range.stepSeconds(), descriptor.multiplier());
            return new SeriesResponse(
                    target.id(), metricId, descriptor.metricName(), descriptor.displayName(), descriptor.unit(),
                    "PROMETHEUS_APPLICATION", "Prometheus",
                    "POD", podSelector.scopeDetail(target.deployment(), podFilter),
                    rangeName, range.stepSeconds(), start, end, end,
                    promResp.status(), promResp.reason(),
                    promResp.truncated(), promResp.warnings(), promResp.points(),
                    promResp.reasonCode(), null);
        } catch (Exception error) {
            String status = mapExceptionToStatus(error);
            String reasonCode = "FORBIDDEN".equals(status) ? "PROMETHEUS_AUTH_REJECTED" : "PROMETHEUS_UNAVAILABLE";
            return emptySeries(target.id(), metricId, metricName,
                    humanizeMetricName(metricName, inferMetricType(metricName, "")),
                    inferUnit(metricName, "", false), "PROMETHEUS_APPLICATION", "Prometheus",
                    descriptor != null ? descriptor.scope().name() : "POD",
                    podFilter != null ? "Pod (" + ns + "/" + podFilter + ")" : "Pods in " + ns + "/" + target.deployment(),
                    rangeName, range.stepSeconds(), start, end, end,
                    status, reasonCode,
                    "Prometheus historical query failed (" + status.toLowerCase(Locale.ROOT).replace('_', ' ') + ").", null);
        }
    }

    private record SingleDescriptorLookup(DiscoveredDescriptor descriptor, boolean authRejected, Integer httpStatus) {}

    private SingleDescriptorLookup resolveSingleMetricDescriptor(
            ReadOnlyHttp transport,
            String base,
            Target target,
            String metricId,
            String metricName,
            List<String> ownedPods,
            SystemInspector.ServiceBindingResolution bindingResolution,
            Instant start,
            Instant end) throws IOException {
        long endSec = end.getEpochSecond();
        long startSec = start.getEpochSecond();
        String ns = target.namespace();

        // Check Pod scope first (matches mixed-layout preference: Pod over Service, never double-counted)
        ScopedSelector podSelector = ScopedSelector.forPods(ns, ownedPods, namespaceLabel);
        SeriesScanResult podScan = scanSeriesWithMatcher(
                transport, base, podSelector.toSeriesMatcherForMetric(metricName), podSelector, ownedPods, startSec, endSec, 50);
        if (podScan.authRejected()) {
            return new SingleDescriptorLookup(null, true, podScan.httpStatus());
        }
        if (podScan.rawMetricNames().contains(metricName + "_bucket") || podScan.rawMetricNames().contains(metricName)) {
            Map<String, PromMetadata> metadata = fetchMetadata(transport, base);
            DiscoveredDescriptor built = buildDescriptorFromScan(metricId, metricName, podScan.rawMetricNames(), metadata, MetricScope.POD, null);
            return new SingleDescriptorLookup(built, false, 200);
        }

        // Check Service scope ONLY when verified Kubernetes Service binding is active
        if (bindingResolution.isVerified()) {
            ScopedSelector svcSelector = ScopedSelector.forService(ns, bindingResolution.verified(), namespaceLabel, serviceLabel);
            SeriesScanResult svcScan = scanSeriesWithMatcher(
                    transport, base, svcSelector.toSeriesMatcherForMetric(metricName), svcSelector, List.of(), startSec, endSec, 50);
            if (svcScan.authRejected()) {
                return new SingleDescriptorLookup(null, true, svcScan.httpStatus());
            }
            if (svcScan.rawMetricNames().contains(metricName + "_bucket") || svcScan.rawMetricNames().contains(metricName)) {
                Map<String, PromMetadata> metadata = fetchMetadata(transport, base);
                DiscoveredDescriptor built = buildDescriptorFromScan(metricId, metricName, svcScan.rawMetricNames(), metadata,
                        MetricScope.SERVICE, bindingResolution.verified());
                return new SingleDescriptorLookup(built, false, 200);
            }
        }
        return new SingleDescriptorLookup(null, false, 200);
    }

    private static DiscoveredDescriptor buildDescriptorFromScan(
            String metricId,
            String metricName,
            Set<String> matchedNames,
            Map<String, PromMetadata> metadata,
            MetricScope scope,
            SystemInspector.VerifiedService verifiedService) {
        boolean isHistogram = matchedNames.contains(metricName + "_bucket");
        PromMetadata meta = metadata.get(metricName);
        String type = isHistogram ? "HISTOGRAM" : inferMetricType(metricName, meta == null ? "" : meta.type());
        String unit = inferUnit(metricName, meta == null ? "" : meta.unit(), isHistogram);
        double mult = (isHistogram && "ms".equals(unit) && metricName.endsWith("_seconds")) ? 1000.0 : 1.0;
        String displayName = humanizeMetricName(metricName, type);
        return new DiscoveredDescriptor(
                metricId, metricName, displayName, type, unit, mult, scope,
                verifiedService == null ? null : verifiedService.name(),
                verifiedService == null ? null : verifiedService.uid());
    }

    private DiscoveredDescriptor lookupCachedDescriptor(Target target, ConnectionStore.Material config, String metricId) {
        var key = new DescriptorCacheKey(target.id(), target.revision(), config.revision(), config.version(),
                persistedBindingKey(target));
        Cached<Map<String, DiscoveredDescriptor>> cached = descriptorCache.get(key);
        if (cached != null && cached.expiresAt().isAfter(clock.instant())) {
            return cached.value().get(metricId);
        }
        return null;
    }

    private SeriesResponse executeSeriesAgainstPrometheus(
            ConnectionStore.Material config, Target target, String metricId, String metricName,
            String displayName, String unit, String source, String sourceLabel, String scope, String scopeDetail,
            String serviceBindingRef, String rangeName, RangeSpec range, Instant start, Instant end,
            String promql, double multiplier, boolean allowResourceFallback) {
        String base = sanitizePrometheusBase(config.prometheusUrl());
        try (var transport = new ReadOnlyHttp(policy, base, config.prometheusCa(), config.prometheusToken(), true)) {
            var promResp = executePromQueryRange(transport, base, promql, start, end, range.stepSeconds(), multiplier);
            if ("AVAILABLE".equals(promResp.status()) || !allowResourceFallback) {
                String reasonCode = "NO_DATA".equals(promResp.status()) && "PROMETHEUS_CADVISOR".equals(source)
                        ? "CADVISOR_METRICS_MISSING" : promResp.reasonCode();
                return new SeriesResponse(
                        target.id(), metricId, metricName, displayName, unit,
                        source, sourceLabel, scope, scopeDetail, rangeName, range.stepSeconds(),
                        start, end, end, promResp.status(), promResp.reason(),
                        promResp.truncated(), promResp.warnings(), promResp.points(),
                        reasonCode, serviceBindingRef);
            }
            return null;
        } catch (Exception error) {
            if (!allowResourceFallback) {
                String status = mapExceptionToStatus(error);
                String reasonCode = "FORBIDDEN".equals(status) ? "PROMETHEUS_AUTH_REJECTED" : "PROMETHEUS_UNAVAILABLE";
                return emptySeries(target.id(), metricId, metricName, displayName, unit, source, sourceLabel,
                        scope, scopeDetail, rangeName, range.stepSeconds(), start, end, end,
                        status, reasonCode,
                        "Prometheus historical query failed (" + status.toLowerCase(Locale.ROOT).replace('_', ' ') + ").",
                        serviceBindingRef);
            }
            return null;
        }
    }

    private SystemInspector.ServiceBindingResolution resolveServiceBinding(Target target, ConnectionStore.Material config) {
        SystemInspector.ServiceBindingResolution res = inspector.resolveMonitoringService(target, config);
        if (res != null) return res;
        return SystemInspector.ServiceBindingResolution.unbound("NO_MATCHING_SERVICE",
                "No Kubernetes Service binding verified for Deployment '" + target.deployment() + "'.");
    }

    private static ServiceBindingInfo toBindingInfo(Target target, SystemInspector.ServiceBindingResolution resolution) {
        List<ServiceCandidate> candidates = resolution.candidates() == null ? List.of() : resolution.candidates().stream()
                .map(c -> new ServiceCandidate(c.name(), c.uid(), c.selector()))
                .toList();
        String svcName = resolution.verified() != null ? resolution.verified().name() : target.monitoringServiceName();
        String svcUid = resolution.verified() != null ? resolution.verified().uid() : target.monitoringServiceUid();
        return new ServiceBindingInfo(
                resolution.status(), resolution.reasonCode(), svcName, svcUid,
                resolution.persisted(), resolution.message(), candidates);
    }

    private static String persistedBindingKey(Target target) {
        String name = target.monitoringServiceName() == null ? "" : target.monitoringServiceName().trim();
        String uid = target.monitoringServiceUid() == null ? "" : target.monitoringServiceUid().trim();
        return name + ":" + uid;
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

    private record PromRangeResult(String status, String reasonCode, String reason, boolean truncated,
                                   List<String> warnings, List<SeriesPoint> points) {}

    private PromRangeResult executePromQueryRange(
            ReadOnlyHttp transport, String base, String promql, Instant start, Instant end, int stepSeconds, double multiplier)
            throws IOException {
        String url = base + "/api/v1/query_range?query=" + urlEncode(promql)
                + "&start=" + start.getEpochSecond()
                + "&end=" + end.getEpochSecond()
                + "&step=" + stepSeconds;
        var response = transport.get(url);
        if (response.status() != 200) {
            String status = mapHttpStatus(response.status(), "");
            String reasonCode = (response.status() == 401 || response.status() == 403)
                    ? "PROMETHEUS_AUTH_REJECTED" : "PROMETHEUS_UNAVAILABLE";
            return new PromRangeResult(status, reasonCode, "Prometheus returned HTTP " + response.status() + ".", false, List.of(), List.of());
        }
        JsonNode root = json.readTree(response.body());
        List<String> warnings = new ArrayList<>();
        collectJsonWarnings(warnings, root.path("warnings"));
        if (!"success".equals(root.path("status").asText())) {
            return new PromRangeResult("INVALID_RESPONSE", "INVALID_RESPONSE", "Prometheus query_range did not succeed.", false, warnings, List.of());
        }
        JsonNode results = root.path("data").path("result");
        if (!results.isArray() || results.isEmpty()) {
            return new PromRangeResult("NO_DATA", "NO_SERIES_FOR_SCOPE", "Prometheus returned no samples in this time range.", false, warnings, List.of());
        }
        JsonNode values = results.get(0).path("values");
        if (!values.isArray() || values.isEmpty()) {
            return new PromRangeResult("NO_DATA", "NO_SERIES_FOR_SCOPE", "Prometheus returned an empty series in this time range.", false, warnings, List.of());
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
            return new PromRangeResult("NO_DATA", "NO_SERIES_FOR_SCOPE", "No valid numeric points were present in this time range.", truncated, warnings, List.of());
        }
        return new PromRangeResult("AVAILABLE", "OK", null, truncated, List.copyOf(warnings), List.copyOf(points));
    }

    private ScalarSample queryInstantScalar(ReadOnlyHttp transport, String base, String promql, Instant now) {
        try {
            var response = transport.get(base + "/api/v1/query?query=" + urlEncode(promql));
            if (response.status() == 401 || response.status() == 403) {
                return new ScalarSample(null, null, "FORBIDDEN", "PROMETHEUS_AUTH_REJECTED",
                        "Prometheus denied query access (HTTP " + response.status() + ").", List.of());
            }
            if (response.status() != 200) {
                return new ScalarSample(null, null, "UNAVAILABLE", "PROMETHEUS_UNAVAILABLE",
                        "Prometheus returned HTTP " + response.status() + ".", List.of());
            }
            JsonNode root = json.readTree(response.body());
            List<String> warnings = new ArrayList<>();
            collectJsonWarnings(warnings, root.path("warnings"));
            if (!"success".equals(root.path("status").asText())) {
                return new ScalarSample(null, null, "INVALID_RESPONSE", "INVALID_RESPONSE",
                        "Prometheus returned an unsuccessful query payload.", warnings);
            }
            JsonNode results = root.path("data").path("result");
            if (!results.isArray() || results.isEmpty()) {
                return new ScalarSample(null, null, "NO_DATA", "NO_SERIES_FOR_SCOPE",
                        "No active series returned for this metric.", warnings);
            }
            JsonNode pair = results.get(0).path("value");
            if (!pair.isArray() || pair.size() < 2) {
                return new ScalarSample(null, null, "INVALID_RESPONSE", "INVALID_RESPONSE",
                        "Malformed Prometheus sample tuple.", warnings);
            }
            double sampleSec = pair.get(0).asDouble(Double.NaN);
            if (!Double.isFinite(sampleSec)) {
                return new ScalarSample(null, null, "INVALID_RESPONSE", "INVALID_RESPONSE",
                        "Invalid sample timestamp.", warnings);
            }
            long sampleMs = Math.round(sampleSec * 1000.0);
            long nowMs = now.toEpochMilli();
            Instant ts = Instant.ofEpochMilli(sampleMs);
            if (sampleMs < nowMs - FRESHNESS_BOUND_MS || sampleMs > nowMs + 5_000L) {
                return new ScalarSample(null, ts, "STALE", "SAMPLE_STALE",
                        "Latest sample is older than 120 seconds (last observed at " + ts + ").", warnings);
            }
            Double val = parseNumericValue(pair.get(1).asText(""));
            if (val == null || val < 0.0) {
                return new ScalarSample(null, ts, "INVALID_RESPONSE", "INVALID_RESPONSE",
                        "Sample value was NaN, infinite, or negative.", warnings);
            }
            return new ScalarSample(val, ts, "AVAILABLE", "OK", null, warnings);
        } catch (Exception error) {
            String status = mapExceptionToStatus(error);
            String reasonCode = "FORBIDDEN".equals(status) ? "PROMETHEUS_AUTH_REJECTED" : "PROMETHEUS_UNAVAILABLE";
            return new ScalarSample(null, null, status, reasonCode, "Could not query Prometheus.", List.of());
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
        String reasonCode = latest != null ? "OK" : "NO_RUN_EVIDENCE";
        String reason = latest != null
                ? "From latest saved load test run."
                : "No completed load test results recorded for this service yet.";
        String guide = latest != null ? null : "Run a bounded k6 load test to populate latency, throughput, and error rate metrics.";
        String scopeDetail = latest != null ? "Latest run (" + target.name() + ")" : target.name();
        sources.add(new SourceStatus("k6_results", "k6 Load Test Results", status, reason,
                latest == null ? null : latest.collectedAt(), guide, reasonCode));

        metrics.add(new CatalogMetric(
                "k6:http_latency_p95_ms", "k6_http_req_duration_p95_ms", "HTTP p95 latency",
                "APPLICATION", "K6_RESULTS", "k6 Results", "SUMMARY", "ms",
                "RUN", scopeDetail,
                latest == null ? null : latest.p95Ms(),
                latest == null ? null : latest.collectedAt(),
                latest != null && latest.p95Ms() != null ? "AVAILABLE" : "NO_DATA",
                latest != null && latest.p95Ms() != null ? null : reason,
                guide, false, latest != null && latest.p95Ms() != null ? "OK" : "NO_RUN_EVIDENCE", null));
        metrics.add(new CatalogMetric(
                "k6:http_throughput_rps", "k6_http_reqs_rate", "HTTP throughput",
                "APPLICATION", "K6_RESULTS", "k6 Results", "GAUGE", "req/s",
                "RUN", scopeDetail,
                latest == null ? null : latest.throughputRps(),
                latest == null ? null : latest.collectedAt(),
                latest != null && latest.throughputRps() != null ? "AVAILABLE" : "NO_DATA",
                latest != null && latest.throughputRps() != null ? null : reason,
                guide, false, latest != null && latest.throughputRps() != null ? "OK" : "NO_RUN_EVIDENCE", null));
        metrics.add(new CatalogMetric(
                "k6:http_error_rate_pct", "k6_http_req_failed_pct", "HTTP error rate",
                "APPLICATION", "K6_RESULTS", "k6 Results", "GAUGE", "%",
                "RUN", scopeDetail,
                latest == null ? null : latest.errorRatePct(),
                latest == null ? null : latest.collectedAt(),
                latest != null && latest.errorRatePct() != null ? "AVAILABLE" : "NO_DATA",
                latest != null && latest.errorRatePct() != null ? null : reason,
                guide, false, latest != null && latest.errorRatePct() != null ? "OK" : "NO_RUN_EVIDENCE", null));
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
            String status, String reasonCode, String reason, String guidance) {
        metrics.add(new CatalogMetric(
                "prom:container_fs_usage_bytes", "container_fs_usage_bytes", "Disk usage",
                "CONTAINER", "PROMETHEUS_CADVISOR", "Prometheus (cAdvisor)", "GAUGE", "MiB",
                "CONTAINER", containerScope, null, null, status, reason, guidance, true, reasonCode, null));
        metrics.add(new CatalogMetric(
                "prom:container_network_receive_bytes_total", "container_network_receive_bytes_total", "Network receive rate",
                "POD", "PROMETHEUS_CADVISOR", "Prometheus (cAdvisor)", "COUNTER", "KiB/s",
                "POD", podScope, null, null, status, reason, guidance, true, reasonCode, null));
        metrics.add(new CatalogMetric(
                "prom:container_network_transmit_bytes_total", "container_network_transmit_bytes_total", "Network transmit rate",
                "POD", "PROMETHEUS_CADVISOR", "Prometheus (cAdvisor)", "COUNTER", "KiB/s",
                "POD", podScope, null, null, status, reason, guidance, true, reasonCode, null));
    }

    private static void addUnconfiguredCapabilities(
            List<CapabilityStatus> capabilities, String reasonCode, String status, String reason, String guidance) {
        capabilities.add(new CapabilityStatus("filesystem", "Container filesystem", status, reasonCode, reason, "CONTAINER", null, guidance));
        capabilities.add(new CapabilityStatus("network_receive", "Pod network receive", status, reasonCode, reason, "POD", null, guidance));
        capabilities.add(new CapabilityStatus("network_transmit", "Pod network transmit", status, reasonCode, reason, "POD", null, guidance));
        capabilities.add(new CapabilityStatus("resource_history", "Continuous CPU/memory history", status, reasonCode, reason, "CONTAINER", null, guidance));
        capabilities.add(new CapabilityStatus("application_metrics", "Application metrics", status, reasonCode, reason, "SERVICE", null, guidance));
    }

    private static String cadvisorReasonCode(ScalarSample sample) {
        if ("AVAILABLE".equals(sample.status())) return "OK";
        if ("NO_DATA".equals(sample.status())) return "CADVISOR_METRICS_MISSING";
        if ("STALE".equals(sample.status())) return "SAMPLE_STALE";
        return sample.reasonCode() != null ? sample.reasonCode() : "PROMETHEUS_UNAVAILABLE";
    }

    private static String cadvisorReasonMessage(ScalarSample sample, String metricName, String scopeDetail) {
        if ("AVAILABLE".equals(sample.status())) return null;
        if ("STALE".equals(sample.status())) return staleReason(metricName, sample.timestamp());
        if ("NO_DATA".equals(sample.status())) {
            return "cAdvisor collector series '" + metricName + "' is absent in Prometheus for " + scopeDetail
                    + ". Enable kubelet /metrics/cadvisor scraping with namespace/pod/container labels.";
        }
        return Objects.requireNonNullElse(sample.reason(), "Could not query cAdvisor series '" + metricName + "'.");
    }

    private static String staleReason(String subject, Instant lastObservedAt) {
        return lastObservedAt != null
                ? subject + " samples are stale (>120s old; last observed at " + lastObservedAt + ")."
                : subject + " samples are stale (>120s old).";
    }

    private static String mapStatusToReasonCode(String status, String prefix) {
        return switch (status) {
            case "AVAILABLE" -> "OK";
            case "NOT_CONFIGURED" -> prefix + "_NOT_CONFIGURED";
            case "FORBIDDEN" -> prefix + "_AUTH_REJECTED";
            case "STALE" -> "SAMPLE_STALE";
            case "INVALID_RESPONSE" -> "INVALID_RESPONSE";
            case "NO_DATA" -> "NO_SERIES_FOR_SCOPE";
            default -> prefix + "_UNAVAILABLE";
        };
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

    // Centralized PromQL builders shared identically across discovery, instant queries, and historical query_range
    private static String buildInstantPromql(String name, String type, String unit, ScopedSelector selector) {
        String matcher = selector.toPromqlMatcher();
        if ("HISTOGRAM".equals(type)) {
            return "histogram_quantile(0.95, sum by (le) (rate(" + name + "_bucket" + matcher + "[5m])))";
        }
        if ("COUNTER".equals(type)) {
            return "sum(rate(" + name + matcher + "[5m]))";
        }
        return gaugeAggregator(name, unit) + "(" + name + matcher + ")";
    }

    private static String buildRangePromql(String name, String type, String unit, ScopedSelector selector) {
        return buildInstantPromql(name, type, unit, selector);
    }

    private static String gaugeAggregator(String name, String unit) {
        if (name.endsWith("_max")) return "max";
        if (name.endsWith("_min")) return "min";
        if (name.endsWith("_ratio") || name.endsWith("_percent") || name.endsWith("_pct")
                || name.endsWith("_usage") || "ratio".equals(unit) || "%".equals(unit)) {
            return "avg";
        }
        return "sum";
    }

    private static String buildCadvisorDiskPromql(ScopedSelector containerSelector) {
        return "sum(max by (" + containerSelector.namespaceLabel()
                + ", pod, container, device) (container_fs_usage_bytes" + containerSelector.toPromqlMatcher() + "))";
    }

    private static String buildCadvisorNetworkRxPromql(ScopedSelector podSelector) {
        return "sum(max by (" + podSelector.namespaceLabel()
                + ", pod, interface) (rate(container_network_receive_bytes_total" + podSelector.toPodNetworkMatcher() + "[2m])))";
    }

    private static String buildCadvisorNetworkTxPromql(ScopedSelector podSelector) {
        return "sum(max by (" + podSelector.namespaceLabel()
                + ", pod, interface) (rate(container_network_transmit_bytes_total" + podSelector.toPodNetworkMatcher() + "[2m])))";
    }

    private static String buildCadvisorCpuRangePromql(ScopedSelector containerSelector) {
        return "sum(max by (" + containerSelector.namespaceLabel()
                + ", pod, container) (rate(container_cpu_usage_seconds_total" + containerSelector.toPromqlMatcher() + "[2m]))) * 1000";
    }

    private static String buildCadvisorMemoryRangePromql(ScopedSelector containerSelector) {
        return "sum(max by (" + containerSelector.namespaceLabel()
                + ", pod, container) (container_memory_working_set_bytes" + containerSelector.toPromqlMatcher() + ")) / 1048576";
    }

    private static String buildCadvisorResourceHistoryProbePromql(ScopedSelector containerSelector) {
        String matcher = containerSelector.toPromqlMatcher();
        return "count(container_cpu_usage_seconds_total" + matcher + ") or count(container_memory_working_set_bytes" + matcher + ")";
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
        if (name.endsWith("_seconds_count")) return "/s";
        if (name.endsWith("_seconds")) return "s";
        if (name.endsWith("_milliseconds") || name.endsWith("_ms")) return "ms";
        if (name.endsWith("_bytes_total")) return "bytes/s";
        if (name.endsWith("_bytes")) return "bytes";
        if (name.endsWith("_ratio")) return "ratio";
        if (name.endsWith("_percent") || name.endsWith("_pct")) return "%";
        if (name.endsWith("_total") || name.endsWith("_count")) return "/s";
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
            String status, String reasonCode, String reason, String serviceBindingRef) {
        return new SeriesResponse(targetId, metricId, metricName, displayName, unit, source, sourceLabel,
                scope, scopeDetail, range, stepSeconds, start, end, collectedAt, status, reason,
                false, List.of(), List.of(), reasonCode, serviceBindingRef);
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
