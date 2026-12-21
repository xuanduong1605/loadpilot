package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpsConfigurator;
import com.sun.net.httpserver.HttpsServer;
import dev.loadpilot.integrations.*;
import dev.loadpilot.targets.Target;
import dev.loadpilot.targets.TargetStore;
import java.io.IOException;
import java.math.BigDecimal;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import okhttp3.tls.HandshakeCertificates;
import okhttp3.tls.HeldCertificate;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * Tests B07/B08/B09 plus PROM-01 through PROM-14:
 * - Service-scoped and Pod-scoped Prometheus discovery, mixed layouts without double-counting
 * - Strict namespace and Service isolation, ambiguous/empty-selector/ExternalName/UID-changed fail-closed behavior
 * - Instant/historical query symmetry, per-Pod filter scope limitation, zero/missing/stale/restored states
 * - Counter reset and classic histogram p95 seconds-to-ms conversion in Service scope
 * - Independent cAdvisor disk/network/history capability detection and auto-discovery on refresh
 * - Automatic shared Kubernetes Prometheus token renewal retry (401 -> rotated v2)
 * - Series/family/range limits, forged/injected query rejection, and concurrent coalescing
 */
class MetricCatalogServiceTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test
    void prom02ExistingPodDiscoveryZeroValuesDynamicAdditionsAndLimits() throws Exception {
        UUID targetId = UUID.randomUUID();
        try (var prom = new MetricsFixture()) {
            var targets = mock(TargetStore.class);
            var target = new Target(targetId, "order-api", "http://order.lp-acceptance.svc.cluster.local:8080",
                    "STAGING", "lp-acceptance", "order-deploy", "app", null, null, 1L, Instant.now(), Instant.now(), null);
            when(targets.get(targetId)).thenReturn(target);

            var connections = mock(ConnectionStore.class);
            when(connections.material(targetId)).thenReturn(new ConnectionStore.Material(
                    1, 1, "INDEPENDENT", prom.origin, prom.ca, "inspect-token",
                    prom.origin, prom.ca, "prom-token", false, false));

            var inspector = mock(SystemInspector.class);
            Instant now = Instant.now();
            var inspection = new Inspection(
                    targetId, 1L, 1L, now,
                    new Inspection.Check("READY", "ok", now, "API", 200),
                    new Inspection.Check("READY", "ok", now, "Kubernetes", 200),
                    new Inspection.Check("READY", "ok", now, "Kubernetes PodMetrics", 200),
                    new Inspection.Check("READY", "ok", now, "Prometheus", 200),
                    new Inspection.Workload("uid-1", 1L, 1L, 2, 2, 2, 2),
                    List.of(
                            new Inspection.Pod("order-pod-1", "Running", true, 0, null, null, null, null,
                                    new Inspection.Usage("READY", now.minusSeconds(10), "30s",
                                            new BigDecimal("120"), new BigDecimal("67108864"))),
                            new Inspection.Pod("order-pod-2", "Running", true, 1, null, null, null, null,
                                    new Inspection.Usage("READY", now.minusSeconds(10), "30s",
                                            new BigDecimal("80"), new BigDecimal("33554432")))));
            when(inspector.resources(targetId)).thenReturn(inspection);

            var policy = new EndpointPolicy(prom.origin, "127.0.0.1");
            var service = new MetricCatalogService(targets, connections, inspector, policy, JSON, null);

            var catalog = service.catalog(targetId, null, true);
            assertThat(catalog.pods()).containsExactly("order-pod-1", "order-pod-2");
            assertThat(catalog.warnings()).contains("PromQL engine notice");

            var byId = indexById(catalog);

            assertThat(byId.get("k8s:cpu_usage_millicores").latestValue()).isEqualTo(200.0);
            assertThat(byId.get("k8s:memory_working_set_mib").latestValue()).isEqualTo(96.0);
            assertThat(byId.get("k8s:ready_replicas").latestValue()).isEqualTo(2.0);
            assertThat(byId.get("k8s:pod_restarts").latestValue()).isEqualTo(1.0);
            assertThat(byId.get("prom:container_fs_usage_bytes").latestValue()).isEqualTo(128.0);
            assertThat(byId.get("prom:container_network_receive_bytes_total").scope()).isEqualTo("POD");
            assertThat(byId.get("prom:container_network_receive_bytes_total").latestValue()).isEqualTo(50.0);
            assertThat(byId.get("prom:app_queue_depth").status()).isEqualTo("AVAILABLE");
            assertThat(byId.get("prom:app_queue_depth").scope()).isEqualTo("POD");
            assertThat(byId.get("prom:app_queue_depth").latestValue()).isEqualTo(0.0);
            assertThat(byId.get("prom:app_requests_total").metricType()).isEqualTo("COUNTER");
            assertThat(byId.get("prom:app_requests_total").latestValue()).isEqualTo(12.5);
            assertThat(byId.get("prom:app_request_duration_seconds").metricType()).isEqualTo("HISTOGRAM");
            assertThat(byId.get("prom:app_request_duration_seconds").unit()).isEqualTo("ms");
            assertThat(byId.get("prom:app_request_duration_seconds").latestValue()).isEqualTo(42.0);
            assertThat(byId).doesNotContainKey("prom:app_request_duration_seconds_bucket");
            assertThat(byId).doesNotContainKey("prom:denied_sentinel_gauge");

            prom.includeExtraMetric.set(true);
            var refreshed = service.catalog(targetId, null, true);
            assertThat(refreshed.metrics().stream().map(MetricCatalogService.CatalogMetric::id))
                    .contains("prom:app_orders_processed_total");

            var series = service.querySeries(targetId, "prom:app_queue_depth", "15m", null);
            assertThat(series.status()).isEqualTo("AVAILABLE");
            assertThat(series.points()).hasSize(2);
            assertThat(series.points().getFirst().value()).isEqualTo(0.0);
            assertThat(series.points().getLast().value()).isEqualTo(7.0);

            assertThatThrownBy(() -> service.catalog(targetId, "denied-pod-1", true))
                    .isInstanceOf(ConnectionProblem.class)
                    .extracting(e -> ((ConnectionProblem) e).code()).isEqualTo("SCOPE_DENIED");
            assertThatThrownBy(() -> service.querySeries(targetId, "prom:up{namespace=\"lp-denied\"}", "15m", null))
                    .isInstanceOf(ConnectionProblem.class)
                    .extracting(e -> ((ConnectionProblem) e).code()).isEqualTo("INVALID_METRIC_QUERY");
            assertThatThrownBy(() -> service.querySeries(targetId, "prom:app_queue_depth", "30d", null))
                    .isInstanceOf(ConnectionProblem.class)
                    .extracting(e -> ((ConnectionProblem) e).code()).isEqualTo("INVALID_METRIC_QUERY");

            prom.seriesCalls.set(0);
            service.evictTarget(targetId);
            var pool = Executors.newFixedThreadPool(10);
            try {
                List<Callable<MetricCatalogService.MetricCatalog>> tasks = Collections.nCopies(10,
                        () -> service.catalog(targetId, null, false));
                var futures = pool.invokeAll(tasks);
                for (var f : futures) assertThat(f.get().targetId()).isEqualTo(targetId);
                assertThat(prom.seriesCalls.get()).isEqualTo(1);
            } finally {
                pool.shutdownNow();
            }
        }
    }

    @Test
    void retriesOnceOnSharedKubernetesPrometheusRotation401() throws Exception {
        try (var fixture = new MetricsFixture()) {
            fixture.requiredToken = "rotated-v2-token";
            UUID targetId = UUID.randomUUID();
            Target target = new Target(targetId, "Order API", "http://order.local:8080", "STAGING",
                    "lp-acceptance", "order-api", "app", null, null, 1, Instant.now(), Instant.now(), null);

            String proxyUrl = fixture.origin + "/api/v1/namespaces/lp-acceptance/services/order-lab-prometheus:9090/proxy";
            var targets = mock(TargetStore.class);
            when(targets.get(targetId)).thenReturn(target);

            var connections = mock(ConnectionStore.class);
            var staleMaterial = new ConnectionStore.Material(
                    1, 1, "SHARED_KUBERNETES", fixture.origin, fixture.ca, "old-v1-token",
                    proxyUrl, fixture.ca, "old-v1-token", false, false);
            var freshMaterial = new ConnectionStore.Material(
                    1, 2, "SHARED_KUBERNETES", fixture.origin, fixture.ca, "rotated-v2-token",
                    proxyUrl, fixture.ca, "rotated-v2-token", false, false);
            when(connections.material(targetId)).thenReturn(staleMaterial, freshMaterial, staleMaterial, freshMaterial);

            var inspector = mock(SystemInspector.class);
            Instant now = Instant.now();
            var pod = new Inspection.Pod("order-pod-1", "Running", true, 0,
                    BigDecimal.valueOf(100), BigDecimal.valueOf(500), BigDecimal.valueOf(64 * 1048576L), BigDecimal.valueOf(256 * 1048576L),
                    new Inspection.Usage("READY", now, "30s", BigDecimal.valueOf(50), BigDecimal.valueOf(32 * 1048576L)));
            var inspection = new Inspection(targetId, 1, 1, now,
                    new Inspection.Check("READY", "ok", now, "API", 200),
                    new Inspection.Check("READY", "ok", now, "K8s", 200),
                    new Inspection.Check("READY", "ok", now, "PodMetrics", 200),
                    new Inspection.Check("READY", "ok", now, "Prometheus", 200),
                    new Inspection.Workload("uid-1", 1L, 1L, 1, 1, 1, 1), List.of(pod));
            when(inspector.resources(targetId)).thenReturn(inspection);

            var policy = new EndpointPolicy(fixture.origin, "127.0.0.1");
            var service = new MetricCatalogService(targets, connections, inspector, policy, JSON, null, Clock.systemUTC());

            var catalog = service.catalog(targetId, null, true);
            assertThat(catalog.sources().stream().filter(s -> "prometheus".equals(s.id())).findFirst().orElseThrow().status())
                    .isEqualTo("AVAILABLE");
            assertThat(catalog.metrics().stream().map(MetricCatalogService.CatalogMetric::id))
                    .contains("prom:app_queue_depth");

            var series = service.querySeries(targetId, "prom:app_queue_depth", "15m", null);
            assertThat(series.status()).isEqualTo("AVAILABLE");
            assertThat(series.points()).hasSize(2);
        }
    }

    @Test
    void prom01ServiceOnlyDiscoveryUsesVerifiedServiceScopeIndependentlyOfExecutionUrl() throws Exception {
        try (var lab = new OrderLabFixture()) {
            // Execution URL intentionally differs from Kubernetes Service name (192.0.2.2:8081 vs catalog-service)
            var h = lab.harness("http://192.0.2.2:8081", "catalog-service", "svc-uid-catalog-1");
            lab.addSevenOrderLabHttpCounterSeries();

            var catalog = h.catalog.catalog(h.targetId, null, true);
            assertThat(catalog.serviceBinding()).isNotNull();
            assertThat(catalog.serviceBinding().status()).isEqualTo("VERIFIED");
            assertThat(catalog.serviceBinding().serviceName()).isEqualTo("catalog-service");
            assertThat(catalog.serviceBinding().serviceUid()).isEqualTo("svc-uid-catalog-1");

            var byId = indexById(catalog);
            var httpCounter = byId.get("prom:http_server_requests_seconds_count");
            assertThat(httpCounter).isNotNull();
            assertThat(httpCounter.status()).isEqualTo("AVAILABLE");
            assertThat(httpCounter.scope()).isEqualTo("SERVICE");
            assertThat(httpCounter.scopeDetail()).isEqualTo("Service (order-lab-dev/catalog-service)");
            assertThat(httpCounter.serviceBinding()).isEqualTo("order-lab-dev/catalog-service");
            assertThat(httpCounter.metricType()).isEqualTo("COUNTER");
            assertThat(httpCounter.unit()).isEqualTo("/s");
            assertThat(httpCounter.latestValue()).isEqualTo(14.0);

            // Verify exact /api/v1/series request included authorized namespace + verified service + pod=""
            assertThat(lab.seriesQueries).anySatisfy(q ->
                    assertThat(q).contains("namespace=\"order-lab-dev\"", "service=\"catalog-service\"", "pod=\"\""));
        }
    }

    @Test
    void prom03MixedPodAndServiceLayoutsPreferPodScopeAndNeverDoubleCount() throws Exception {
        try (var lab = new OrderLabFixture()) {
            var h = lab.harness("http://192.0.2.2:8081", "catalog-service", "svc-uid-catalog-1");
            // Same metric exposed in BOTH Pod layout and Service layout (10.0 each -> MUST NOT sum to 20.0!)
            lab.addPodSeries("shared_requests_total", "order-lab-dev", "catalog-service-pod-1");
            lab.addServiceSeries("shared_requests_total", "order-lab-dev", "catalog-service");
            // Distinct metric exposed ONLY at Service layout
            lab.addServiceSeries("service_only_requests_count", "order-lab-dev", "catalog-service");

            lab.instantValues.put("shared_requests_total|POD", 10.0);
            lab.instantValues.put("shared_requests_total|SERVICE", 10.0);
            lab.instantValues.put("service_only_requests_count|SERVICE", 7.5);

            var catalog = h.catalog.catalog(h.targetId, null, true);
            var byId = indexById(catalog);

            var shared = byId.get("prom:shared_requests_total");
            assertThat(shared.scope()).isEqualTo("POD");
            assertThat(shared.latestValue()).isEqualTo(10.0);

            var svcOnly = byId.get("prom:service_only_requests_count");
            assertThat(svcOnly.scope()).isEqualTo("SERVICE");
            assertThat(svcOnly.serviceBinding()).isEqualTo("order-lab-dev/catalog-service");
            assertThat(svcOnly.latestValue()).isEqualTo(7.5);

            // Verify no query combined pod and service layouts
            assertThat(lab.instantQueries).anyMatch(q ->
                    q.contains("shared_requests_total{namespace=\"order-lab-dev\",pod=~\"catalog-service-pod-1|catalog-service-pod-2\"}"));
            assertThat(lab.instantQueries).noneMatch(q ->
                    q.contains("shared_requests_total") && q.contains("service=\"catalog-service\""));
            assertThat(lab.instantQueries).anyMatch(q ->
                    q.contains("service_only_requests_count{namespace=\"order-lab-dev\",service=\"catalog-service\",pod=\"\"}"));
        }
    }

    @Test
    void prom04AndProm05NamespaceAndServiceIsolationExcludeUnauthorizedSeriesAndRejectCrossBinding() throws Exception {
        try (var lab = new OrderLabFixture()) {
            var h = lab.harness("http://192.0.2.2:8081", "catalog-service", "svc-uid-catalog-1");
            lab.addSevenOrderLabHttpCounterSeries();
            // PROM-04: Another namespace with same Service name "catalog-service" and sentinel metric/value
            lab.injectedUntrustedSeries.add("{\"__name__\":\"denied_namespace_sentinel_gauge\",\"namespace\":\"lp-denied\",\"service\":\"catalog-service\"}");
            // PROM-05: Unrelated Service in order-lab-dev with identical & extra metric names
            lab.services.add(new OrderLabFixture.K8sSvc("inventory-service", "svc-uid-inv-1", "ClusterIP", Map.of("app", "inventory-service")));
            lab.injectedUntrustedSeries.add("{\"__name__\":\"unrelated_inventory_gauge\",\"namespace\":\"order-lab-dev\",\"service\":\"inventory-service\"}");
            lab.injectedUntrustedSeries.add("{\"__name__\":\"http_server_requests_seconds_count\",\"namespace\":\"order-lab-dev\",\"service\":\"inventory-service\"}");

            var catalog = h.catalog.catalog(h.targetId, null, true);
            var byId = indexById(catalog);

            assertThat(byId).containsKey("prom:http_server_requests_seconds_count");
            assertThat(byId).doesNotContainKey("prom:denied_namespace_sentinel_gauge");
            assertThat(byId).doesNotContainKey("prom:unrelated_inventory_gauge");
            assertThat(byId.get("prom:http_server_requests_seconds_count").latestValue()).isEqualTo(14.0);

            // Every upstream Prometheus request must carry namespace="order-lab-dev" and never inventory-service or lp-denied
            assertThat(lab.seriesQueries).allSatisfy(q -> {
                assertThat(q).contains("namespace=\"order-lab-dev\"");
                assertThat(q).doesNotContain("lp-denied").doesNotContain("inventory-service");
            });
            assertThat(lab.instantQueries).allSatisfy(q -> {
                assertThat(q).contains("namespace=\"order-lab-dev\"");
                assertThat(q).doesNotContain("lp-denied").doesNotContain("inventory-service");
            });

            // PROM-05: Attempting to bind unrelated inventory-service to Catalog fails closed
            assertThatThrownBy(() -> h.inspector.verifyMonitoringServiceSelection(h.targetId, "inventory-service"))
                    .isInstanceOf(ConnectionProblem.class)
                    .extracting(e -> ((ConnectionProblem) e).code()).isEqualTo("SERVICE_BINDING_INVALID");
            assertThatThrownBy(() -> h.catalog.querySeries(h.targetId, "prom:http_server_requests_seconds_count{service=\"inventory-service\"}", "15m", null))
                    .isInstanceOf(ConnectionProblem.class)
                    .extracting(e -> ((ConnectionProblem) e).code()).isEqualTo("INVALID_METRIC_QUERY");
        }
    }

    @Test
    void prom06AmbiguousEmptySelectorExternalNameAndUidChangedBindingsFailClosedWithoutFallback() throws Exception {
        // Case A: Multiple Services with overlapping selectors and no explicit binding -> AMBIGUOUS
        try (var lab = new OrderLabFixture()) {
            lab.services.add(new OrderLabFixture.K8sSvc("catalog-canary", "svc-uid-canary-1", "ClusterIP", Map.of("app", "catalog-service")));
            lab.addSevenOrderLabHttpCounterSeries();
            var h = lab.harness("http://192.0.2.2:8081", null, null);

            var catalog = h.catalog.catalog(h.targetId, null, true);
            assertThat(catalog.serviceBinding().status()).isEqualTo("AMBIGUOUS");
            assertThat(catalog.serviceBinding().reasonCode()).isEqualTo("SERVICE_BINDING_AMBIGUOUS");
            assertThat(catalog.serviceBinding().candidates()).extracting(MetricCatalogService.ServiceCandidate::serviceName)
                    .containsExactly("catalog-canary", "catalog-service");
            assertThat(indexById(catalog)).doesNotContainKey("prom:http_server_requests_seconds_count");
            // Zero Service-scoped or namespace-only fallback queries issued!
            assertThat(lab.seriesQueries).noneMatch(q -> q.contains("service=") || q.equals("match[]={namespace=\"order-lab-dev\"}"));

            var chart = h.catalog.querySeries(h.targetId, "prom:http_server_requests_seconds_count", "15m", null);
            assertThat(chart.status()).isEqualTo("SCOPE_UNAVAILABLE");
            assertThat(chart.reasonCode()).isEqualTo("SERVICE_BINDING_AMBIGUOUS");
            assertThat(lab.rangeQueries).isEmpty();
        }

        // Case B: Empty selector and ExternalName only -> UNBOUND (never falls back to namespace-only)
        try (var lab = new OrderLabFixture()) {
            lab.services.clear();
            lab.services.add(new OrderLabFixture.K8sSvc("catalog-service", "svc-uid-empty", "ClusterIP", Map.of()));
            lab.services.add(new OrderLabFixture.K8sSvc("catalog-external", "svc-uid-ext", "ExternalName", Map.of("app", "catalog-service")));
            lab.addSevenOrderLabHttpCounterSeries();
            var h = lab.harness("http://192.0.2.2:8081", null, null);

            var catalog = h.catalog.catalog(h.targetId, null, true);
            assertThat(catalog.serviceBinding().status()).isEqualTo("UNBOUND");
            assertThat(catalog.serviceBinding().reasonCode()).isEqualTo("NO_MATCHING_SERVICE");
            assertThat(indexById(catalog)).doesNotContainKey("prom:http_server_requests_seconds_count");
            assertThat(lab.seriesQueries).noneMatch(q -> q.contains("service="));
        }

        // Case C: Persisted Service UID differs from live Kubernetes Service UID -> UID_CHANGED
        try (var lab = new OrderLabFixture()) {
            lab.addSevenOrderLabHttpCounterSeries();
            var h = lab.harness("http://192.0.2.2:8081", "catalog-service", "svc-uid-old-recreated");

            var catalog = h.catalog.catalog(h.targetId, null, true);
            assertThat(catalog.serviceBinding().status()).isEqualTo("UID_CHANGED");
            assertThat(catalog.serviceBinding().reasonCode()).isEqualTo("SERVICE_BINDING_UID_CHANGED");
            assertThat(indexById(catalog)).doesNotContainKey("prom:http_server_requests_seconds_count");
            assertThat(lab.seriesQueries).noneMatch(q -> q.contains("service=\"catalog-service\""));
        }
    }

    @Test
    void prom07InstantAndHistoricalRangeQueriesShareExactServiceSelectorAndMetadata() throws Exception {
        try (var lab = new OrderLabFixture()) {
            // Also verify unambiguous automatic inference for existing targets with null persisted binding!
            var h = lab.harness("http://192.0.2.2:8081", null, null);
            lab.addSevenOrderLabHttpCounterSeries();

            var catalog = h.catalog.catalog(h.targetId, null, true);
            var metric = indexById(catalog).get("prom:http_server_requests_seconds_count");
            assertThat(metric.scope()).isEqualTo("SERVICE");
            assertThat(metric.unit()).isEqualTo("/s");

            var s15m = h.catalog.querySeries(h.targetId, "prom:http_server_requests_seconds_count", "15m", null);
            var s1h = h.catalog.querySeries(h.targetId, "prom:http_server_requests_seconds_count", "1h", null);

            for (var series : List.of(s15m, s1h)) {
                assertThat(series.status()).isEqualTo("AVAILABLE");
                assertThat(series.source()).isEqualTo(metric.source());
                assertThat(series.scope()).isEqualTo("SERVICE");
                assertThat(series.scopeDetail()).isEqualTo(metric.scopeDetail());
                assertThat(series.serviceBinding()).isEqualTo("order-lab-dev/catalog-service");
                assertThat(series.unit()).isEqualTo(metric.unit());
                assertThat(series.points()).hasSize(2);
            }
            assertThat(s15m.stepSeconds()).isEqualTo(15);
            assertThat(s1h.stepSeconds()).isEqualTo(60);

            String expectedPromql = "sum(rate(http_server_requests_seconds_count{namespace=\"order-lab-dev\",service=\"catalog-service\",pod=\"\"}[5m]))";
            assertThat(lab.instantQueries).anyMatch(q -> q.contains(expectedPromql));
            assertThat(lab.rangeQueries).anyMatch(q -> q.contains(expectedPromql) && q.contains("step=15"));
            assertThat(lab.rangeQueries).anyMatch(q -> q.contains(expectedPromql) && q.contains("step=60"));
        }
    }

    @Test
    void prom08PerPodFilterOnServiceOnlyMetricReportsScopeLimitationInsteadOfServiceAggregate() throws Exception {
        try (var lab = new OrderLabFixture()) {
            var h = lab.harness("http://192.0.2.2:8081", "catalog-service", "svc-uid-catalog-1");
            lab.addSevenOrderLabHttpCounterSeries();

            var podCatalog = h.catalog.catalog(h.targetId, "catalog-service-pod-1", true);
            var metric = indexById(podCatalog).get("prom:http_server_requests_seconds_count");
            assertThat(metric).isNotNull();
            assertThat(metric.scope()).isEqualTo("SERVICE");
            assertThat(metric.status()).isEqualTo("SCOPE_UNAVAILABLE");
            assertThat(metric.reasonCode()).isEqualTo("SERVICE_SCOPE_ONLY");
            assertThat(metric.latestValue()).isNull();
            assertThat(metric.statusReason()).contains("Service scope", "catalog-service-pod-1");
            // Never executed a Service-scoped instant query under a per-Pod filter!
            assertThat(lab.instantQueries).noneMatch(q -> q.contains("http_server_requests_seconds_count"));

            var podSeries = h.catalog.querySeries(h.targetId, "prom:http_server_requests_seconds_count", "15m", "catalog-service-pod-1");
            assertThat(podSeries.status()).isEqualTo("SCOPE_UNAVAILABLE");
            assertThat(podSeries.reasonCode()).isEqualTo("SERVICE_SCOPE_ONLY");
            assertThat(podSeries.points()).isEmpty();
            assertThat(lab.rangeQueries).isEmpty();
        }
    }

    @Test
    void prom09ZeroMissingStaleAndRestoredSamplesArePreservedAccurately() throws Exception {
        try (var lab = new OrderLabFixture()) {
            var h = lab.harness("http://192.0.2.2:8081", "catalog-service", "svc-uid-catalog-1");
            lab.addServiceSeries("catalog_active_sessions", "order-lab-dev", "catalog-service");

            // 1. Measured zero -> AVAILABLE with 0.0
            lab.instantValues.put("catalog_active_sessions|SERVICE", 0.0);
            var zeroCatalog = h.catalog.catalog(h.targetId, null, true);
            var zeroMetric = indexById(zeroCatalog).get("prom:catalog_active_sessions");
            assertThat(zeroMetric.status()).isEqualTo("AVAILABLE");
            assertThat(zeroMetric.reasonCode()).isEqualTo("OK");
            assertThat(zeroMetric.latestValue()).isEqualTo(0.0);

            // 2. Samples removed -> NO_DATA with null
            lab.instantValues.remove("catalog_active_sessions|SERVICE");
            var missingCatalog = h.catalog.catalog(h.targetId, null, true);
            var missingMetric = indexById(missingCatalog).get("prom:catalog_active_sessions");
            assertThat(missingMetric.status()).isEqualTo("NO_DATA");
            assertThat(missingMetric.latestValue()).isNull();

            // 3. Stale sample (300s old) -> STALE with null value and preserved lastSampleAt
            lab.instantValues.put("catalog_active_sessions|SERVICE", 5.0);
            lab.staleMetrics.add("catalog_active_sessions");
            var staleCatalog = h.catalog.catalog(h.targetId, null, true);
            var staleMetric = indexById(staleCatalog).get("prom:catalog_active_sessions");
            assertThat(staleMetric.status()).isEqualTo("STALE");
            assertThat(staleMetric.reasonCode()).isEqualTo("SAMPLE_STALE");
            assertThat(staleMetric.latestValue()).isNull();
            assertThat(staleMetric.lastSampleAt()).isNotNull();

            // 4. Restored fresh sample -> AVAILABLE automatically on refresh
            lab.staleMetrics.remove("catalog_active_sessions");
            lab.instantValues.put("catalog_active_sessions|SERVICE", 19.0);
            var restoredCatalog = h.catalog.catalog(h.targetId, null, true);
            var restoredMetric = indexById(restoredCatalog).get("prom:catalog_active_sessions");
            assertThat(restoredMetric.status()).isEqualTo("AVAILABLE");
            assertThat(restoredMetric.latestValue()).isEqualTo(19.0);
        }
    }

    @Test
    void prom10CounterResetAndClassicHistogramDistributionInServiceScope() throws Exception {
        try (var lab = new OrderLabFixture()) {
            var h = lab.harness("http://192.0.2.2:8081", "catalog-service", "svc-uid-catalog-1");
            // Counter with real counter reset calculation: [100 -> 160 -> (reset) 20 -> 80] over 180s = (60 + 20 + 60)/180 = 0.7778 /s
            double resetSafeRate = computePromRateWithReset(new double[]{100.0, 160.0, 20.0, 80.0}, 180.0);
            // Classic histogram distribution: le 0.05->50, 0.1->90, 0.2->100, +Inf->100 => p95 = 0.15s = 150.0 ms
            double p95Seconds = computeClassicHistogramQuantile(0.95,
                    new double[]{0.05, 0.10, 0.20, Double.POSITIVE_INFINITY},
                    new double[]{50.0, 90.0, 100.0, 100.0});

            lab.addServiceSeries("catalog_orders_total", "order-lab-dev", "catalog-service");
            lab.addServiceSeries("http_server_requests_seconds_bucket", "order-lab-dev", "catalog-service");
            lab.addServiceSeries("http_server_requests_seconds_sum", "order-lab-dev", "catalog-service");
            lab.addServiceSeries("http_server_requests_seconds_count", "order-lab-dev", "catalog-service");

            lab.instantValues.put("catalog_orders_total|SERVICE", resetSafeRate);
            lab.instantValues.put("http_server_requests_seconds_bucket|SERVICE", p95Seconds);
            lab.rangeValues.put("catalog_orders_total|SERVICE", List.of(resetSafeRate, resetSafeRate));
            lab.rangeValues.put("http_server_requests_seconds_bucket|SERVICE", List.of(p95Seconds, p95Seconds));

            var catalog = h.catalog.catalog(h.targetId, null, true);
            var byId = indexById(catalog);

            var counter = byId.get("prom:catalog_orders_total");
            assertThat(counter.metricType()).isEqualTo("COUNTER");
            assertThat(counter.scope()).isEqualTo("SERVICE");
            assertThat(counter.unit()).isEqualTo("/s");
            assertThat(counter.latestValue()).isCloseTo(140.0 / 180.0, org.assertj.core.data.Offset.offset(0.0001));

            var hist = byId.get("prom:http_server_requests_seconds");
            assertThat(hist.metricType()).isEqualTo("HISTOGRAM");
            assertThat(hist.scope()).isEqualTo("SERVICE");
            assertThat(hist.unit()).isEqualTo("ms");
            assertThat(hist.latestValue()).isCloseTo(150.0, org.assertj.core.data.Offset.offset(0.01));
            assertThat(byId).doesNotContainKey("prom:http_server_requests_seconds_bucket");

            // Cold historical query after cache eviction must reconstruct histogram + seconds->ms identically
            h.catalog.evictTarget(h.targetId);
            var histChart = h.catalog.querySeries(h.targetId, "prom:http_server_requests_seconds", "15m", null);
            assertThat(histChart.status()).isEqualTo("AVAILABLE");
            assertThat(histChart.scope()).isEqualTo("SERVICE");
            assertThat(histChart.unit()).isEqualTo("ms");
            assertThat(histChart.points().getFirst().value()).isCloseTo(150.0, org.assertj.core.data.Offset.offset(0.01));
            assertThat(lab.rangeQueries).anyMatch(q -> q.contains(
                    "histogram_quantile(0.95, sum by (le) (rate(http_server_requests_seconds_bucket{namespace=\"order-lab-dev\",service=\"catalog-service\",pod=\"\"}[5m])))"));
        }
    }

    @Test
    void prom11AndProm12CadvisorAbsentDiagnosticsAndAutoDiscoveryWhenCollectorEnabled() throws Exception {
        try (var lab = new OrderLabFixture()) {
            var h = lab.harness("http://192.0.2.2:8081", "catalog-service", "svc-uid-catalog-1");
            lab.addSevenOrderLabHttpCounterSeries();
            lab.cadvisorEnabled = false;

            // PROM-11: cAdvisor absent -> PodMetrics CPU/RAM & Service app metrics live; disk/network/history report CADVISOR_METRICS_MISSING
            var absent = h.catalog.catalog(h.targetId, null, true);
            var absentById = indexById(absent);
            var absentCaps = indexCapabilities(absent);

            assertThat(absent.sources().stream().filter(s -> "prometheus".equals(s.id())).findFirst().orElseThrow().status())
                    .isEqualTo("AVAILABLE");
            assertThat(absentById.get("k8s:cpu_usage_millicores").status()).isEqualTo("AVAILABLE");
            assertThat(absentById.get("k8s:memory_working_set_mib").status()).isEqualTo("AVAILABLE");
            assertThat(absentById.get("prom:http_server_requests_seconds_count").status()).isEqualTo("AVAILABLE");

            for (String cid : List.of("prom:container_fs_usage_bytes", "prom:container_network_receive_bytes_total", "prom:container_network_transmit_bytes_total")) {
                assertThat(absentById.get(cid).status()).isEqualTo("NO_DATA");
                assertThat(absentById.get(cid).reasonCode()).isEqualTo("CADVISOR_METRICS_MISSING");
                assertThat(absentById.get(cid).latestValue()).isNull(); // Never fabricated from PodMetrics!
            }
            assertThat(absentCaps.get("application_metrics").status()).isEqualTo("AVAILABLE");
            assertThat(absentCaps.get("filesystem").reasonCode()).isEqualTo("CADVISOR_METRICS_MISSING");
            assertThat(absentCaps.get("network_receive").reasonCode()).isEqualTo("CADVISOR_METRICS_MISSING");
            assertThat(absentCaps.get("network_transmit").reasonCode()).isEqualTo("CADVISOR_METRICS_MISSING");
            assertThat(absentCaps.get("resource_history").reasonCode()).isEqualTo("CADVISOR_METRICS_MISSING");

            // PROM-12: Enable cAdvisor series for two owned replicas WITHOUT reconnecting -> auto-discovered on refresh!
            lab.cadvisorEnabled = true;
            var restored = h.catalog.catalog(h.targetId, null, true);
            var restoredById = indexById(restored);
            var restoredCaps = indexCapabilities(restored);

            assertThat(restoredById.get("prom:container_fs_usage_bytes").status()).isEqualTo("AVAILABLE");
            assertThat(restoredById.get("prom:container_fs_usage_bytes").scope()).isEqualTo("CONTAINER");
            assertThat(restoredById.get("prom:container_fs_usage_bytes").latestValue()).isEqualTo(256.0); // 2 replicas * 128 MiB
            assertThat(restoredById.get("prom:container_network_receive_bytes_total").status()).isEqualTo("AVAILABLE");
            assertThat(restoredById.get("prom:container_network_receive_bytes_total").scope()).isEqualTo("POD");
            assertThat(restoredById.get("prom:container_network_receive_bytes_total").latestValue()).isEqualTo(100.0); // 2 replicas * 50 KiB/s
            assertThat(restoredById.get("prom:container_network_transmit_bytes_total").status()).isEqualTo("AVAILABLE");
            assertThat(restoredById.get("prom:container_network_transmit_bytes_total").latestValue()).isEqualTo(40.0);

            assertThat(restoredCaps.get("filesystem").status()).isEqualTo("AVAILABLE");
            assertThat(restoredCaps.get("network_receive").status()).isEqualTo("AVAILABLE");
            assertThat(restoredCaps.get("network_transmit").status()).isEqualTo("AVAILABLE");
            assertThat(restoredCaps.get("resource_history").status()).isEqualTo("AVAILABLE");

            // Verify loopback exclusion and deduplication grouping on cAdvisor queries
            assertThat(lab.instantQueries).anyMatch(q -> q.contains("max by (namespace, pod, container, device)")
                    && q.contains("container_fs_usage_bytes{namespace=\"order-lab-dev\",pod=~\"catalog-service-pod-1|catalog-service-pod-2\",container=\"catalog\"}"));
            assertThat(lab.instantQueries).anyMatch(q -> q.contains("max by (namespace, pod, interface)")
                    && q.contains("interface!=\"lo\""));
        }
    }

    @Test
    void prom13AutomaticRenewalRetriesUpstream401AndPreservesServiceScopeAndRevision() throws Exception {
        try (var lab = new OrderLabFixture()) {
            lab.addSevenOrderLabHttpCounterSeries();
            UUID targetId = UUID.randomUUID();
            Target target = new Target(targetId, "Catalog", "http://192.0.2.2:8081", "STAGING",
                    "order-lab-dev", "catalog-service", "catalog", null, null, 3L,
                    Instant.now(), Instant.now(), null, "catalog-service", "svc-uid-catalog-1");

            String proxyUrl = lab.origin + "/api/v1/namespaces/order-lab-dev/services/prometheus:9090/proxy";
            var v1 = new ConnectionStore.Material(7, 1, "SHARED_KUBERNETES", lab.origin, lab.ca, "token-v1",
                    proxyUrl, lab.ca, "token-v1", false, false);
            var v2 = new ConnectionStore.Material(7, 2, "SHARED_KUBERNETES", lab.origin, lab.ca, "token-v2",
                    proxyUrl, lab.ca, "token-v2", false, false);

            var targets = mock(TargetStore.class);
            when(targets.get(targetId)).thenReturn(target);
            var connections = mock(ConnectionStore.class);
            // Discovery uses v1 cleanly; then token rotates to v2 before historical query, causing one 401 -> retry with v2!
            when(connections.material(targetId)).thenReturn(v1, v1, v2, v2);
            when(connections.inspectionKubernetesMaterial(targetId)).thenReturn(
                    new ConnectionStore.KubernetesMaterial(7, 1, lab.origin, lab.ca, "token-v1"),
                    new ConnectionStore.KubernetesMaterial(7, 2, lab.origin, lab.ca, "token-v2"));

            var policy = new EndpointPolicy(lab.origin, "127.0.0.1");
            var inspector = new SystemInspector(targets, connections, policy, JSON);
            var catalogService = new MetricCatalogService(targets, connections, inspector, policy, JSON, null);

            lab.acceptedToken = "token-v1";
            var catalog = catalogService.catalog(targetId, null, true);
            assertThat(catalog.connectionRevision()).isEqualTo(7L);
            assertThat(catalog.credentialVersion()).isEqualTo(1L);
            assertThat(indexById(catalog).get("prom:http_server_requests_seconds_count").scope()).isEqualTo("SERVICE");

            // Rotate credential in cluster before historical query (v1 now returns HTTP 401!)
            lab.acceptedToken = "token-v2";
            lab.rejected401Count.set(0);

            var series = catalogService.querySeries(targetId, "prom:http_server_requests_seconds_count", "15m", null);
            assertThat(lab.rejected401Count.get()).isGreaterThanOrEqualTo(1);
            assertThat(series.status()).isEqualTo("AVAILABLE");
            assertThat(series.scope()).isEqualTo("SERVICE");
            assertThat(series.serviceBinding()).isEqualTo("order-lab-dev/catalog-service");
            assertThat(series.unit()).isEqualTo("/s");
            assertThat(series.points()).hasSize(2);
        }
    }

    @Test
    void prom14ResourceLimitsTruncationInjectionRejectionAndConcurrentCoalescing() throws Exception {
        try (var lab = new OrderLabFixture()) {
            var h = lab.harness("http://192.0.2.2:8081", "catalog-service", "svc-uid-catalog-1");
            // 600 high-cardinality series across 65 distinct Service-scoped metric families + 300 range points
            lab.highCardinalityFamilyCount = 65;
            lab.highCardinalityExtraSeries = 540;
            lab.oversizedRangePoints = 300;

            var catalog = h.catalog.catalog(h.targetId, null, true);
            assertThat(catalog.truncated()).isTrue();
            assertThat(catalog.warnings()).anyMatch(w -> w.contains("exceeded 500 series"));
            assertThat(catalog.warnings()).anyMatch(w -> w.contains("capped at 50 application metric families"));
            long promAppCount = catalog.metrics().stream()
                    .filter(m -> "PROMETHEUS_APPLICATION".equals(m.source())).count();
            assertThat(promAppCount).isLessThanOrEqualTo(50);

            String firstAppId = catalog.metrics().stream()
                    .filter(m -> "PROMETHEUS_APPLICATION".equals(m.source()))
                    .findFirst().orElseThrow().id();
            var range = h.catalog.querySeries(h.targetId, firstAppId, "15m", null);
            assertThat(range.truncated()).isTrue();
            assertThat(range.points()).hasSize(250);
            assertThat(range.warnings()).anyMatch(w -> w.contains("exceeded 250 points"));

            // Reject forged metric names, injected selectors, unbounded ranges, unauthorized pod filter
            for (String badId : List.of("prom:http_req{namespace=\"lp-denied\"}", "prom:a;b", "raw_promql", "prom:../admin")) {
                assertThatThrownBy(() -> h.catalog.querySeries(h.targetId, badId, "15m", null))
                        .isInstanceOf(ConnectionProblem.class)
                        .extracting(e -> ((ConnectionProblem) e).code()).isEqualTo("INVALID_METRIC_QUERY");
            }
            assertThatThrownBy(() -> h.catalog.querySeries(h.targetId, firstAppId, "7d", null))
                    .isInstanceOf(ConnectionProblem.class)
                    .extracting(e -> ((ConnectionProblem) e).code()).isEqualTo("INVALID_METRIC_QUERY");
            assertThatThrownBy(() -> h.catalog.querySeries(h.targetId, firstAppId, "15m", "unauthorized-pod"))
                    .isInstanceOf(ConnectionProblem.class)
                    .extracting(e -> ((ConnectionProblem) e).code()).isEqualTo("SCOPE_DENIED");

            // Concurrent coalescing for Service-scoped catalog and historical series queries
            lab.highCardinalityFamilyCount = 0;
            lab.highCardinalityExtraSeries = 0;
            lab.oversizedRangePoints = 0;
            lab.addSevenOrderLabHttpCounterSeries();
            h.catalog.evictTarget(h.targetId);
            lab.seriesCalls.set(0);
            lab.rangeCalls.set(0);

            var pool = Executors.newFixedThreadPool(10);
            try {
                List<Callable<MetricCatalogService.MetricCatalog>> catTasks = Collections.nCopies(10,
                        () -> h.catalog.catalog(h.targetId, null, false));
                var catFutures = pool.invokeAll(catTasks);
                for (var f : catFutures) assertThat(f.get().serviceBinding().status()).isEqualTo("VERIFIED");
                // Exactly 2 /api/v1/series calls (1 Pod scope + 1 Service scope) across 10 concurrent callers
                assertThat(lab.seriesCalls.get()).isEqualTo(2);

                List<Callable<MetricCatalogService.SeriesResponse>> serTasks = Collections.nCopies(10,
                        () -> h.catalog.querySeries(h.targetId, "prom:http_server_requests_seconds_count", "15m", null));
                var serFutures = pool.invokeAll(serTasks);
                for (var f : serFutures) assertThat(f.get().status()).isEqualTo("AVAILABLE");
                assertThat(lab.rangeCalls.get()).isEqualTo(1);
            } finally {
                pool.shutdownNow();
            }
        }
    }

    private static Map<String, MetricCatalogService.CatalogMetric> indexById(MetricCatalogService.MetricCatalog catalog) {
        Map<String, MetricCatalogService.CatalogMetric> map = new LinkedHashMap<>();
        for (var m : catalog.metrics()) map.put(m.id(), m);
        return map;
    }

    private static Map<String, MetricCatalogService.CapabilityStatus> indexCapabilities(MetricCatalogService.MetricCatalog catalog) {
        Map<String, MetricCatalogService.CapabilityStatus> map = new LinkedHashMap<>();
        for (var c : catalog.capabilities()) map.put(c.id(), c);
        return map;
    }

    private static double computePromRateWithReset(double[] samples, double windowSeconds) {
        double increase = 0.0;
        for (int i = 1; i < samples.length; i++) {
            increase += samples[i] >= samples[i - 1] ? (samples[i] - samples[i - 1]) : samples[i];
        }
        return increase / windowSeconds;
    }

    private static double computeClassicHistogramQuantile(double quantile, double[] upperBounds, double[] counts) {
        double total = counts[counts.length - 1];
        double rank = quantile * total;
        for (int i = 0; i < upperBounds.length; i++) {
            if (counts[i] >= rank) {
                if (i == 0) return upperBounds[0] * (rank / counts[0]);
                double prevCount = counts[i - 1];
                double prevBound = upperBounds[i - 1];
                return prevBound + ((rank - prevCount) / (counts[i] - prevCount)) * (upperBounds[i] - prevBound);
            }
        }
        return upperBounds[upperBounds.length - 1];
    }

    /**
     * Full end-to-end TLS Kubernetes + Prometheus fixture exercising real SystemInspector + MetricCatalogService.
     */
    private static final class OrderLabFixture implements AutoCloseable {
        record K8sSvc(String name, String uid, String type, Map<String, String> selector) {}
        record Harness(UUID targetId, SystemInspector inspector, MetricCatalogService catalog) {}

        private final HttpsServer server;
        final String ca;
        final String origin;
        final List<K8sSvc> services = new CopyOnWriteArrayList<>();
        final List<String> podSeriesJson = new CopyOnWriteArrayList<>();
        final List<String> serviceSeriesJson = new CopyOnWriteArrayList<>();
        final List<String> injectedUntrustedSeries = new CopyOnWriteArrayList<>();
        final Map<String, Double> instantValues = new ConcurrentHashMap<>();
        final Map<String, List<Double>> rangeValues = new ConcurrentHashMap<>();
        final Set<String> staleMetrics = ConcurrentHashMap.newKeySet();
        final List<String> seriesQueries = new CopyOnWriteArrayList<>();
        final List<String> instantQueries = new CopyOnWriteArrayList<>();
        final List<String> rangeQueries = new CopyOnWriteArrayList<>();
        final AtomicInteger seriesCalls = new AtomicInteger(0);
        final AtomicInteger rangeCalls = new AtomicInteger(0);
        final AtomicInteger rejected401Count = new AtomicInteger(0);
        volatile String acceptedToken = "order-lab-token";
        volatile boolean cadvisorEnabled = false;
        volatile int highCardinalityFamilyCount = 0;
        volatile int highCardinalityExtraSeries = 0;
        volatile int oversizedRangePoints = 0;

        OrderLabFixture() throws Exception {
            services.add(new K8sSvc("catalog-service", "svc-uid-catalog-1", "ClusterIP", Map.of("app", "catalog-service")));
            var cert = new HeldCertificate.Builder()
                    .commonName("order-lab k8s + prom fixture")
                    .addSubjectAlternativeName("127.0.0.1")
                    .certificateAuthority(0)
                    .build();
            ca = cert.certificatePem();
            server = HttpsServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.setHttpsConfigurator(new HttpsConfigurator(
                    new HandshakeCertificates.Builder().heldCertificate(cert).build().sslContext()));
            server.createContext("/", exchange -> {
                try (exchange) {
                    String auth = exchange.getRequestHeaders().getFirst("Authorization");
                    if (!("Bearer " + acceptedToken).equals(auth)) {
                        rejected401Count.incrementAndGet();
                        sendJson(exchange, 401, "{\"error\":\"token rotated\"}");
                        return;
                    }
                    String rawPath = exchange.getRequestURI().getPath();
                    String rawQuery = exchange.getRequestURI().getRawQuery();
                    String decoded = rawQuery == null ? "" : URLDecoder.decode(rawQuery, StandardCharsets.UTF_8);

                    if (rawPath.contains("/proxy")) {
                        String promPath = rawPath.substring(rawPath.indexOf("/proxy") + "/proxy".length());
                        handlePrometheus(exchange, promPath, decoded);
                    } else {
                        handleKubernetes(exchange, rawPath);
                    }
                }
            });
            server.start();
            origin = "https://127.0.0.1:" + server.getAddress().getPort();
        }

        Harness harness(String executionUrl, String persistedSvcName, String persistedSvcUid) {
            UUID targetId = UUID.randomUUID();
            Target target = new Target(targetId, "Catalog Service", executionUrl, "STAGING",
                    "order-lab-dev", "catalog-service", "catalog", null, null, 1L,
                    Instant.now(), Instant.now(), null, persistedSvcName, persistedSvcUid);
            String proxyUrl = origin + "/api/v1/namespaces/order-lab-dev/services/prometheus:9090/proxy";
            var material = new ConnectionStore.Material(1, 1, "SHARED_KUBERNETES", origin, ca, acceptedToken,
                    proxyUrl, ca, acceptedToken, false, false);
            var kubeMat = new ConnectionStore.KubernetesMaterial(1, 1, origin, ca, acceptedToken);

            var targets = mock(TargetStore.class);
            when(targets.get(targetId)).thenReturn(target);
            var connections = mock(ConnectionStore.class);
            when(connections.material(targetId)).thenReturn(material);
            when(connections.inspectionKubernetesMaterial(targetId)).thenReturn(kubeMat);

            var policy = new EndpointPolicy(origin, "127.0.0.1");
            var inspector = new SystemInspector(targets, connections, policy, JSON);
            var catalog = new MetricCatalogService(targets, connections, inspector, policy, JSON, null);
            return new Harness(targetId, inspector, catalog);
        }

        void addSevenOrderLabHttpCounterSeries() {
            String[] uris = {"/", "/api/items", "/api/items/{id}", "/api/categories", "/api/search", "/actuator/health", "/api/featured"};
            for (String uri : uris) {
                serviceSeriesJson.add("{\"__name__\":\"http_server_requests_seconds_count\","
                        + "\"application\":\"catalog-service\",\"instance\":\"catalog-service:8081\","
                        + "\"job\":\"order-lab\",\"namespace\":\"order-lab-dev\",\"service\":\"catalog-service\","
                        + "\"method\":\"GET\",\"status\":\"200\",\"uri\":\"" + uri + "\"}");
            }
            instantValues.put("http_server_requests_seconds_count|SERVICE", 14.0);
            rangeValues.put("http_server_requests_seconds_count|SERVICE", List.of(12.0, 14.0));
        }

        void addPodSeries(String name, String ns, String pod) {
            podSeriesJson.add("{\"__name__\":\"" + name + "\",\"namespace\":\"" + ns + "\",\"pod\":\"" + pod + "\"}");
        }

        void addServiceSeries(String name, String ns, String svc) {
            serviceSeriesJson.add("{\"__name__\":\"" + name + "\",\"namespace\":\"" + ns + "\",\"service\":\"" + svc + "\"}");
        }

        private void handleKubernetes(com.sun.net.httpserver.HttpExchange exchange, String path) throws IOException {
            if (path.equals("/apis/apps/v1/namespaces/order-lab-dev/deployments/catalog-service")) {
                sendJson(exchange, 200, """
                        {"apiVersion":"apps/v1","kind":"Deployment",
                         "metadata":{"name":"catalog-service","namespace":"order-lab-dev","uid":"dep-uid-cat","generation":2},
                         "spec":{"replicas":2,"selector":{"matchLabels":{"app":"catalog-service"}},
                           "template":{"metadata":{"labels":{"app":"catalog-service","tier":"backend"}},
                             "spec":{"containers":[{"name":"catalog","image":"catalog:1"}]}}},
                         "status":{"observedGeneration":2,"replicas":2,"readyReplicas":2,"availableReplicas":2,"updatedReplicas":2}}""");
                return;
            }
            if (path.equals("/apis/apps/v1/namespaces/order-lab-dev/replicasets")) {
                sendJson(exchange, 200, """
                        {"apiVersion":"apps/v1","kind":"ReplicaSetList","items":[
                          {"metadata":{"name":"catalog-service-rs","namespace":"order-lab-dev","uid":"rs-uid-cat",
                            "ownerReferences":[{"apiVersion":"apps/v1","kind":"Deployment","uid":"dep-uid-cat","name":"catalog-service","controller":true}]}}
                        ]}""");
                return;
            }
            if (path.equals("/api/v1/namespaces/order-lab-dev/pods")) {
                sendJson(exchange, 200, """
                        {"apiVersion":"v1","kind":"PodList","metadata":{},"items":[
                          {"metadata":{"name":"catalog-service-pod-1","namespace":"order-lab-dev","uid":"pod-uid-1",
                            "labels":{"app":"catalog-service","tier":"backend"},
                            "ownerReferences":[{"apiVersion":"apps/v1","kind":"ReplicaSet","uid":"rs-uid-cat","name":"catalog-service-rs","controller":true}]},
                           "spec":{"containers":[{"name":"catalog","image":"catalog:1"}]},
                           "status":{"phase":"Running","containerStatuses":[{"name":"catalog","image":"catalog:1","imageID":"cat@1","ready":true,"restartCount":0}]}},
                          {"metadata":{"name":"catalog-service-pod-2","namespace":"order-lab-dev","uid":"pod-uid-2",
                            "labels":{"app":"catalog-service","tier":"backend"},
                            "ownerReferences":[{"apiVersion":"apps/v1","kind":"ReplicaSet","uid":"rs-uid-cat","name":"catalog-service-rs","controller":true}]},
                           "spec":{"containers":[{"name":"catalog","image":"catalog:1"}]},
                           "status":{"phase":"Running","containerStatuses":[{"name":"catalog","image":"catalog:1","imageID":"cat@1","ready":true,"restartCount":0}]}}
                        ]}""");
                return;
            }
            if (path.equals("/apis/metrics.k8s.io/v1beta1/namespaces/order-lab-dev/pods")) {
                String nowIso = Instant.now().toString();
                sendJson(exchange, 200, "{\"kind\":\"PodMetricsList\",\"apiVersion\":\"metrics.k8s.io/v1beta1\",\"items\":["
                        + "{\"metadata\":{\"name\":\"catalog-service-pod-1\",\"namespace\":\"order-lab-dev\"},\"timestamp\":\"" + nowIso + "\",\"window\":\"30s\",\"containers\":[{\"name\":\"catalog\",\"usage\":{\"cpu\":\"100m\",\"memory\":\"64Mi\"}}]},"
                        + "{\"metadata\":{\"name\":\"catalog-service-pod-2\",\"namespace\":\"order-lab-dev\"},\"timestamp\":\"" + nowIso + "\",\"window\":\"30s\",\"containers\":[{\"name\":\"catalog\",\"usage\":{\"cpu\":\"150m\",\"memory\":\"64Mi\"}}]}"
                        + "]}");
                return;
            }
            if (path.equals("/api/v1/namespaces/order-lab-dev/services")) {
                StringBuilder items = new StringBuilder();
                for (int i = 0; i < services.size(); i++) {
                    if (i > 0) items.append(',');
                    K8sSvc svc = services.get(i);
                    String selectorJson = JSON.writeValueAsString(svc.selector());
                    items.append("{\"metadata\":{\"name\":\"").append(svc.name())
                            .append("\",\"namespace\":\"order-lab-dev\",\"uid\":\"").append(svc.uid())
                            .append("\"},\"spec\":{\"type\":\"").append(svc.type())
                            .append("\",\"selector\":").append(selectorJson)
                            .append(",\"ports\":[{\"name\":\"http\",\"port\":8081,\"protocol\":\"TCP\"}]}}");
                }
                sendJson(exchange, 200, "{\"apiVersion\":\"v1\",\"kind\":\"ServiceList\",\"metadata\":{},\"items\":[" + items + "]}");
                return;
            }
            sendJson(exchange, 404, "{}");
        }

        private void handlePrometheus(com.sun.net.httpserver.HttpExchange exchange, String path, String decoded) throws IOException {
            long nowSec = Instant.now().getEpochSecond();
            if ("/-/ready".equals(path)) {
                sendJson(exchange, 200, "Prometheus Ready");
                return;
            }
            if ("/api/v1/metadata".equals(path)) {
                sendJson(exchange, 200, "{\"status\":\"success\",\"data\":{}}");
                return;
            }
            if ("/api/v1/series".equals(path)) {
                seriesCalls.incrementAndGet();
                seriesQueries.add(decoded);
                List<String> matched = new ArrayList<>();
                boolean isServiceMatcher = decoded.contains("service=\"catalog-service\"") && decoded.contains("pod=\"\"");
                boolean isPodMatcher = decoded.contains("pod=~\"");
                if (isServiceMatcher) {
                    matched.addAll(serviceSeriesJson);
                    for (int i = 0; i < highCardinalityFamilyCount; i++) {
                        matched.add("{\"__name__\":\"svc_metric_" + String.format("%03d", i) + "_total\",\"namespace\":\"order-lab-dev\",\"service\":\"catalog-service\"}");
                    }
                    for (int i = 0; i < highCardinalityExtraSeries; i++) {
                        matched.add("{\"__name__\":\"svc_metric_000_total\",\"namespace\":\"order-lab-dev\",\"service\":\"catalog-service\",\"uri\":\"/item/" + i + "\"}");
                    }
                } else if (isPodMatcher) {
                    matched.addAll(podSeriesJson);
                }
                // Always mix in untrusted sentinel series to verify defense-in-depth server-side filtering!
                matched.addAll(injectedUntrustedSeries);
                sendJson(exchange, 200, "{\"status\":\"success\",\"data\":[" + String.join(",", matched) + "]}");
                return;
            }
            if ("/api/v1/query".equals(path)) {
                instantQueries.add(decoded);
                if (decoded.contains("container_fs_usage_bytes")) {
                    sendInstant(exchange, cadvisorEnabled ? 268435456.0 : null, nowSec); // 256 MiB across 2 replicas
                    return;
                }
                if (decoded.contains("container_network_receive_bytes_total")) {
                    sendInstant(exchange, cadvisorEnabled ? 102400.0 : null, nowSec); // 100 KiB/s across 2 replicas
                    return;
                }
                if (decoded.contains("container_network_transmit_bytes_total")) {
                    sendInstant(exchange, cadvisorEnabled ? 40960.0 : null, nowSec); // 40 KiB/s across 2 replicas
                    return;
                }
                if (decoded.contains("container_cpu_usage_seconds_total")) {
                    sendInstant(exchange, cadvisorEnabled ? 2.0 : null, nowSec);
                    return;
                }
                boolean isSvc = decoded.contains("service=\"catalog-service\"") && decoded.contains("pod=\"\"");
                String scopeSuffix = isSvc ? "|SERVICE" : "|POD";
                for (var entry : instantValues.entrySet()) {
                    if (entry.getKey().endsWith(scopeSuffix)) {
                        String metricName = entry.getKey().substring(0, entry.getKey().length() - scopeSuffix.length());
                        if (decoded.contains(metricName)) {
                            long ts = staleMetrics.contains(metricName) ? (nowSec - 300) : nowSec;
                            sendInstant(exchange, entry.getValue(), ts);
                            return;
                        }
                    }
                }
                if (decoded.contains("svc_metric_")) {
                    sendInstant(exchange, 1.0, nowSec);
                    return;
                }
                sendInstant(exchange, null, nowSec);
                return;
            }
            if ("/api/v1/query_range".equals(path)) {
                rangeCalls.incrementAndGet();
                rangeQueries.add(decoded);
                if (oversizedRangePoints > 0) {
                    StringBuilder vals = new StringBuilder();
                    for (int i = 0; i < oversizedRangePoints; i++) {
                        if (i > 0) vals.append(',');
                        vals.append('[').append(nowSec - (oversizedRangePoints - i) * 15L).append(",\"1\"]");
                    }
                    sendJson(exchange, 200, "{\"status\":\"success\",\"data\":{\"resultType\":\"matrix\",\"result\":[{\"metric\":{},\"values\":[" + vals + "]}]}}");
                    return;
                }
                boolean isSvc = decoded.contains("service=\"catalog-service\"") && decoded.contains("pod=\"\"");
                String scopeSuffix = isSvc ? "|SERVICE" : "|POD";
                for (var entry : rangeValues.entrySet()) {
                    if (entry.getKey().endsWith(scopeSuffix)) {
                        String metricName = entry.getKey().substring(0, entry.getKey().length() - scopeSuffix.length());
                        if (decoded.contains(metricName)) {
                            List<Double> pts = entry.getValue();
                            StringBuilder vals = new StringBuilder();
                            for (int i = 0; i < pts.size(); i++) {
                                if (i > 0) vals.append(',');
                                vals.append('[').append(nowSec - (pts.size() - 1 - i) * 60L).append(",\"").append(pts.get(i)).append("\"]");
                            }
                            sendJson(exchange, 200, "{\"status\":\"success\",\"data\":{\"resultType\":\"matrix\",\"result\":[{\"metric\":{},\"values\":[" + vals + "]}]}}");
                            return;
                        }
                    }
                }
                sendJson(exchange, 200, "{\"status\":\"success\",\"data\":{\"resultType\":\"matrix\",\"result\":[]}}");
                return;
            }
            sendJson(exchange, 404, "{}");
        }

        private static void sendInstant(com.sun.net.httpserver.HttpExchange exchange, Double value, long tsSec) throws IOException {
            if (value == null) {
                sendJson(exchange, 200, "{\"status\":\"success\",\"data\":{\"resultType\":\"vector\",\"result\":[]}}");
            } else {
                sendJson(exchange, 200, "{\"status\":\"success\",\"data\":{\"resultType\":\"vector\",\"result\":[{\"metric\":{},\"value\":[" + tsSec + ",\"" + value + "\"]}]}}");
            }
        }

        private static void sendJson(com.sun.net.httpserver.HttpExchange exchange, int status, String body) throws IOException {
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(status, bytes.length);
            exchange.getResponseBody().write(bytes);
        }

        @Override public void close() { server.stop(0); }
    }

    private static final class MetricsFixture implements AutoCloseable {
        private final HttpsServer server;
        final String ca;
        final String origin;
        final AtomicBoolean includeExtraMetric = new AtomicBoolean(false);
        final AtomicInteger seriesCalls = new AtomicInteger(0);
        volatile String requiredToken = null;

        MetricsFixture() throws Exception {
            var cert = new HeldCertificate.Builder()
                    .commonName("metrics catalog fixture")
                    .addSubjectAlternativeName("127.0.0.1")
                    .certificateAuthority(0)
                    .build();
            ca = cert.certificatePem();
            server = HttpsServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.setHttpsConfigurator(new HttpsConfigurator(
                    new HandshakeCertificates.Builder().heldCertificate(cert).build().sslContext()));
            server.createContext("/", exchange -> {
                try (exchange) {
                    String auth = exchange.getRequestHeaders().getFirst("Authorization");
                    if (requiredToken != null && !("Bearer " + requiredToken).equals(auth)) {
                        byte[] denied = "{\"error\":\"token rotated\"}".getBytes(StandardCharsets.UTF_8);
                        exchange.getResponseHeaders().set("Content-Type", "application/json");
                        exchange.sendResponseHeaders(401, denied.length);
                        exchange.getResponseBody().write(denied);
                        return;
                    }
                    String rawPath = exchange.getRequestURI().getPath();
                    String path = rawPath.contains("/proxy") ? rawPath.substring(rawPath.indexOf("/proxy") + "/proxy".length()) : rawPath;
                    String rawQuery = exchange.getRequestURI().getRawQuery();
                    String decoded = rawQuery == null ? "" : URLDecoder.decode(rawQuery, StandardCharsets.UTF_8);
                    long nowSec = Instant.now().getEpochSecond();
                    String body = "{\"status\":\"success\",\"data\":[]}";
                    int status = 200;

                    if (path.equals("/-/ready")) {
                        body = "Prometheus Ready";
                    } else if (path.equals("/api/v1/series")) {
                        seriesCalls.incrementAndGet();
                        String extra = includeExtraMetric.get()
                                ? ",{\"__name__\":\"app_orders_processed_total\",\"namespace\":\"lp-acceptance\",\"pod\":\"order-pod-1\"}"
                                : "";
                        body = "{\"status\":\"success\",\"warnings\":[\"PromQL engine notice\"],\"data\":["
                                + "{\"__name__\":\"app_queue_depth\",\"namespace\":\"lp-acceptance\",\"pod\":\"order-pod-1\"},"
                                + "{\"__name__\":\"app_requests_total\",\"namespace\":\"lp-acceptance\",\"pod\":\"order-pod-1\"},"
                                + "{\"__name__\":\"app_request_duration_seconds_bucket\",\"namespace\":\"lp-acceptance\",\"pod\":\"order-pod-1\"},"
                                + "{\"__name__\":\"app_request_duration_seconds_sum\",\"namespace\":\"lp-acceptance\",\"pod\":\"order-pod-1\"},"
                                + "{\"__name__\":\"app_request_duration_seconds_count\",\"namespace\":\"lp-acceptance\",\"pod\":\"order-pod-1\"},"
                                + "{\"__name__\":\"denied_sentinel_gauge\",\"namespace\":\"lp-denied\",\"pod\":\"order-pod-1\"}"
                                + extra + "]}";
                    } else if (path.equals("/api/v1/metadata")) {
                        body = "{\"status\":\"success\",\"data\":{"
                                + "\"app_queue_depth\":[{\"type\":\"gauge\",\"help\":\"Queue depth\",\"unit\":\"items\"}],"
                                + "\"app_requests_total\":[{\"type\":\"counter\",\"help\":\"Total requests\",\"unit\":\"\"}],"
                                + "\"app_request_duration_seconds\":[{\"type\":\"histogram\",\"help\":\"Latency\",\"unit\":\"\"}]"
                                + "}}";
                    } else if (path.equals("/api/v1/query")) {
                        String val = null;
                        if (decoded.contains("container_fs_usage_bytes")) val = "134217728";
                        else if (decoded.contains("container_network_receive_bytes_total")) val = "51200";
                        else if (decoded.contains("container_network_transmit_bytes_total")) val = "0";
                        else if (decoded.contains("app_queue_depth")) val = "0";
                        else if (decoded.contains("app_requests_total")) val = "12.5";
                        else if (decoded.contains("app_request_duration_seconds_bucket")) val = "0.042";
                        else if (decoded.contains("app_orders_processed_total")) val = "3.0";
                        body = val == null
                                ? "{\"status\":\"success\",\"data\":{\"resultType\":\"vector\",\"result\":[]}}"
                                : "{\"status\":\"success\",\"data\":{\"resultType\":\"vector\",\"result\":[{\"metric\":{},\"value\":[" + nowSec + ",\"" + val + "\"]}]}}";
                    } else if (path.equals("/api/v1/query_range")) {
                        body = "{\"status\":\"success\",\"data\":{\"resultType\":\"matrix\",\"result\":[{\"metric\":{},\"values\":["
                                + "[" + (nowSec - 60) + ",\"0\"],"
                                + "[" + nowSec + ",\"7\"]"
                                + "]}]}}";
                    } else {
                        status = 404;
                    }
                    byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                    exchange.getResponseHeaders().set("Content-Type", "application/json");
                    exchange.sendResponseHeaders(status, bytes.length);
                    exchange.getResponseBody().write(bytes);
                }
            });
            server.start();
            origin = "https://127.0.0.1:" + server.getAddress().getPort();
        }

        @Override public void close() { server.stop(0); }
    }
}
