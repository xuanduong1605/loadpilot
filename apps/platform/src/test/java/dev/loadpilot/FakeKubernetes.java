package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpsConfigurator;
import com.sun.net.httpserver.HttpsServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;
import okhttp3.tls.HandshakeCertificates;
import okhttp3.tls.HeldCertificate;

/** A small HTTPS Kubernetes API with one Deployment. It applies patches the way the real API server does, or refuses them. */
final class FakeKubernetes implements AutoCloseable {
    static final ObjectMapper JSON = new ObjectMapper();
    static final Set<String> NARROW = Set.of("get deployments app-1", "patch deployments app-1", "list horizontalpodautoscalers");

    final String origin;
    final String ca;
    final String namespace;
    final List<String> requests = new CopyOnWriteArrayList<>();
    /** Allowed access reviews, written as "verb resource [name][ everywhere]". */
    volatile Set<String> allowed = NARROW;
    volatile String accountUid = "changer-uid";
    volatile String deploymentUid = "dep-uid-1";
    volatile int replicas = 2;
    volatile String cpuRequest = "500m";
    volatile String cpuLimit = "500m";
    volatile String memory = "256Mi";
    volatile boolean autoscaled;
    volatile int patchStatus = 200;
    private int generation = 1;
    private final HttpsServer server;

    FakeKubernetes(String namespace) throws Exception {
        this.namespace = namespace;
        var certificate = new HeldCertificate.Builder().commonName("fake cluster").addSubjectAlternativeName("127.0.0.1")
                .certificateAuthority(0).build();
        ca = certificate.certificatePem();
        server = HttpsServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.setHttpsConfigurator(new HttpsConfigurator(new HandshakeCertificates.Builder().heldCertificate(certificate).build().sslContext()));
        server.setExecutor(Executors.newCachedThreadPool(run -> { var thread = new Thread(run, "fake-kubernetes"); thread.setDaemon(true); return thread; }));
        server.createContext("/", this::handle);
        server.start();
        origin = "https://127.0.0.1:" + server.getAddress().getPort();
    }

    private void handle(HttpExchange exchange) {
        try (exchange) {
            String method = exchange.getRequestMethod();
            String path = exchange.getRequestURI().getPath();
            byte[] input = exchange.getRequestBody().readAllBytes();
            var reply = JSON.createObjectNode();
            int status = 404;
            String deployment = "/apis/apps/v1/namespaces/" + namespace + "/deployments/app-1";
            if (!"Bearer change-token".equals(exchange.getRequestHeaders().getFirst("Authorization"))) status = 401;
            else if (path.endsWith("/selfsubjectreviews")) {
                reply.putObject("status").putObject("userInfo")
                        .put("username", "system:serviceaccount:" + namespace + ":loadpilot-changer").put("uid", accountUid);
                status = 201;
            } else if (path.endsWith("/selfsubjectaccessreviews")) {
                var asked = JSON.readTree(input).at("/spec/resourceAttributes");
                String question = asked.path("verb").asText() + " " + asked.path("resource").asText()
                        + (asked.has("name") ? " " + asked.path("name").asText() : "") + (asked.path("namespace").asText().isEmpty() ? " everywhere" : "");
                reply.putObject("status").put("allowed", allowed.contains(question));
                status = 201;
            } else if (path.equals("/apis/autoscaling/v2/namespaces/" + namespace + "/horizontalpodautoscalers")) {
                reply.put("apiVersion", "autoscaling/v2").put("kind", "HorizontalPodAutoscalerList");
                var items = reply.putArray("items");
                if (autoscaled) items.addObject().putObject("spec").put("maxReplicas", 5).putObject("scaleTargetRef").put("kind", "Deployment").put("name", "app-1");
                status = 200;
            } else if (path.equals(deployment) && "GET".equals(method)) {
                reply = deployment();
                status = 200;
            } else if (path.equals(deployment) && "PATCH".equals(method)) {
                requests.add(exchange.getRequestHeaders().getFirst("Content-Type") + " " + new String(input, StandardCharsets.UTF_8));
                status = patch(exchange.getRequestHeaders().getFirst("Content-Type"), input);
                if (status == 200) reply = deployment();
            }
            byte[] body = JSON.writeValueAsBytes(reply);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(status, body.length);
            exchange.getResponseBody().write(body);
        } catch (Exception failure) {
            requests.add("FAILED " + failure);
        }
    }

    private synchronized int patch(String type, byte[] input) throws Exception {
        if (patchStatus != 200) return patchStatus;
        if (type == null || !type.startsWith("application/strategic-merge-patch+json")) return 415;
        var patch = JSON.readTree(input);
        if (!deploymentUid.equals(patch.at("/metadata/uid").asText(deploymentUid))) return 409;
        replicas = patch.at("/spec/replicas").asInt(replicas);
        var container = patch.at("/spec/template/spec/containers/0");
        if (container.path("name").asText().equals("app")) {
            cpuRequest = container.at("/resources/requests/cpu").asText(cpuRequest);
            cpuLimit = container.at("/resources/limits/cpu").asText(cpuLimit);
            memory = container.at("/resources/limits/memory").asText(memory);
        }
        generation++;
        return 200;
    }

    private synchronized ObjectNode deployment() {
        var root = JSON.createObjectNode().put("apiVersion", "apps/v1").put("kind", "Deployment");
        root.putObject("metadata").put("name", "app-1").put("namespace", namespace).put("uid", deploymentUid)
                .put("resourceVersion", String.valueOf(generation)).put("generation", generation);
        var spec = root.putObject("spec").put("replicas", replicas);
        spec.putObject("selector").putObject("matchLabels").put("app", "app-1");
        var template = spec.putObject("template");
        template.putObject("metadata").putObject("labels").put("app", "app-1");
        var container = template.putObject("spec").putArray("containers").addObject().put("name", "app").put("image", "app:1");
        var resources = container.putObject("resources");
        resources.putObject("requests").put("cpu", cpuRequest).put("memory", memory);
        resources.putObject("limits").put("cpu", cpuLimit).put("memory", memory);
        root.putObject("status").put("observedGeneration", generation).put("replicas", replicas)
                .put("updatedReplicas", replicas).put("readyReplicas", replicas).put("availableReplicas", replicas);
        return root;
    }

    @Override public void close() { server.stop(0); }
}
