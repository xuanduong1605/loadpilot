package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpsConfigurator;
import com.sun.net.httpserver.HttpsServer;
import dev.loadpilot.integrations.*;
import dev.loadpilot.targets.Target;
import dev.loadpilot.targets.TargetStore;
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
 * Tests B07 (dynamic discovery & capability catalog), B08 (unit accuracy, zero vs missing, sidecar/lp-denied
 * exclusion, histogram & counter handling), and B09 (server-side scoping, injection rejection, coalescing, cache isolation).
 */
class MetricCatalogServiceTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test
    void discoversMetricsAcrossSourcesHandlesDynamicAdditionsZeroValuesAndExcludesDeniedNamespace() throws Exception {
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
                                            new java.math.BigDecimal("120"), new java.math.BigDecimal("67108864"))),
                            new Inspection.Pod("order-pod-2", "Running", true, 1, null, null, null, null,
                                    new Inspection.Usage("READY", now.minusSeconds(10), "30s",
                                            new java.math.BigDecimal("80"), new java.math.BigDecimal("33554432")))));
            when(inspector.resources(targetId)).thenReturn(inspection);

            var policy = new EndpointPolicy(prom.origin, "127.0.0.1");
            var service = new MetricCatalogService(targets, connections, inspector, policy, JSON, null);

            // Initial discovery: PodMetrics (2 replicas summed = 200 mCPU, 96 MiB), K8s API, cAdvisor (disk + pod-level net), app gauge=0, counter, histogram
            var catalog = service.catalog(targetId, null, true);
            assertThat(catalog.pods()).containsExactly("order-pod-1", "order-pod-2");
            assertThat(catalog.warnings()).contains("PromQL engine notice");

            var byId = new HashMap<String, MetricCatalogService.CatalogMetric>();
            catalog.metrics().forEach(m -> byId.put(m.id(), m));

            assertThat(byId.get("k8s:cpu_usage_millicores").latestValue()).isEqualTo(200.0);
            assertThat(byId.get("k8s:memory_working_set_mib").latestValue()).isEqualTo(96.0);
            assertThat(byId.get("k8s:ready_replicas").latestValue()).isEqualTo(2.0);
            assertThat(byId.get("k8s:pod_restarts").latestValue()).isEqualTo(1.0);
            assertThat(byId.get("prom:container_fs_usage_bytes").latestValue()).isEqualTo(128.0); // 128 MiB
            assertThat(byId.get("prom:container_network_receive_bytes_total").scope()).isEqualTo("POD");
            assertThat(byId.get("prom:container_network_receive_bytes_total").latestValue()).isEqualTo(50.0); // 50 KiB/s
            // Genuine zero gauge stays 0.0 (AVAILABLE), NEVER null!
            assertThat(byId.get("prom:app_queue_depth").status()).isEqualTo("AVAILABLE");
            assertThat(byId.get("prom:app_queue_depth").latestValue()).isEqualTo(0.0);
            // Counter rate
            assertThat(byId.get("prom:app_requests_total").metricType()).isEqualTo("COUNTER");
            assertThat(byId.get("prom:app_requests_total").latestValue()).isEqualTo(12.5);
            // Histogram grouped from _bucket/_sum/_count into one metric in ms
            assertThat(byId.get("prom:app_request_duration_seconds").metricType()).isEqualTo("HISTOGRAM");
            assertThat(byId.get("prom:app_request_duration_seconds").unit()).isEqualTo("ms");
            assertThat(byId.get("prom:app_request_duration_seconds").latestValue()).isEqualTo(42.0);
            assertThat(byId).doesNotContainKey("prom:app_request_duration_seconds_bucket");
            // lp-denied sentinel metric MUST NEVER appear!
            assertThat(byId).doesNotContainKey("prom:denied_sentinel_gauge");

            // B07: Add a new metric family dynamically -> appears on refresh without reconnecting
            prom.includeExtraMetric.set(true);
            var refreshed = service.catalog(targetId, null, true);
            assertThat(refreshed.metrics().stream().map(MetricCatalogService.CatalogMetric::id))
                    .contains("prom:app_orders_processed_total");

            // Historical range query returns bounded points with exact values
            var series = service.querySeries(targetId, "prom:app_queue_depth", "15m", null);
            assertThat(series.status()).isEqualTo("AVAILABLE");
            assertThat(series.points()).hasSize(2);
            assertThat(series.points().getFirst().value()).isEqualTo(0.0);
            assertThat(series.points().getLast().value()).isEqualTo(7.0);

            // B09: Reject forged pod name, injected PromQL selector, and unbounded time range
            assertThatThrownBy(() -> service.catalog(targetId, "denied-pod-1", true))
                    .isInstanceOf(ConnectionProblem.class)
                    .extracting(e -> ((ConnectionProblem) e).code()).isEqualTo("SCOPE_DENIED");
            assertThatThrownBy(() -> service.querySeries(targetId, "prom:up{namespace=\"lp-denied\"}", "15m", null))
                    .isInstanceOf(ConnectionProblem.class)
                    .extracting(e -> ((ConnectionProblem) e).code()).isEqualTo("INVALID_METRIC_QUERY");
            assertThatThrownBy(() -> service.querySeries(targetId, "prom:app_queue_depth", "30d", null))
                    .isInstanceOf(ConnectionProblem.class)
                    .extracting(e -> ((ConnectionProblem) e).code()).isEqualTo("INVALID_METRIC_QUERY");

            // B09: 10 concurrent identical catalog queries coalesce & cache cleanly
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
            // First material() returns v1 (rejected 401), reload returns v2 (succeeds!)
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
                                // Sentinel series from unauthorized namespace to prove server-side filtering drops it!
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
                        if (decoded.contains("container_fs_usage_bytes")) val = "134217728"; // 128 MiB
                        else if (decoded.contains("container_network_receive_bytes_total")) val = "51200"; // 50 KiB/s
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
