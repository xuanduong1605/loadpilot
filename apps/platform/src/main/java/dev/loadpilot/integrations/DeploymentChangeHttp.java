package dev.loadpilot.integrations;

import io.kubernetes.client.openapi.ApiClient;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.Proxy;
import java.net.URI;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;
import okhttp3.OkHttpClient;
import okhttp3.Response;
import okhttp3.ResponseBody;

/** A client that can only read and patch one Deployment and list autoscalers in its namespace. */
final class DeploymentChangeHttp {
    static final String PATCH_TYPE = "application/strategic-merge-patch+json";

    private DeploymentChangeHttp() {}

    static ApiClient open(EndpointPolicy policy, String url, String ca, String token, String namespace, String deployment)
            throws IOException {
        URI uri = policy.validate(url, true);
        String host = uri.getHost().replace("[", "").replace("]", "");
        var addresses = policy.resolve(host);
        int port = uri.getPort() < 0 ? 443 : uri.getPort();
        String deploymentPath = "/apis/apps/v1/namespaces/" + namespace + "/deployments/" + deployment;
        String autoscalerPath = "/apis/autoscaling/v2/namespaces/" + namespace + "/horizontalpodautoscalers";
        var api = new ApiClient().setBasePath(url.replaceAll("/+$", ""));
        if (!ca.isBlank()) api.setSslCaCert(new ByteArrayInputStream(ca.getBytes(StandardCharsets.US_ASCII)));
        OkHttpClient http = api.getHttpClient().newBuilder().proxy(Proxy.NO_PROXY).followRedirects(false).followSslRedirects(false)
                .retryOnConnectionFailure(false).connectTimeout(3, TimeUnit.SECONDS).readTimeout(8, TimeUnit.SECONDS)
                .callTimeout(10, TimeUnit.SECONDS).dns(requested -> {
                    if (!host.equalsIgnoreCase(requested)) throw new UnknownHostException("Destination changed");
                    return addresses;
                }).addInterceptor(chain -> {
                    var request = chain.request();
                    var to = request.url();
                    String path = to.encodedPath();
                    boolean read = "GET".equals(request.method()) && (path.equals(deploymentPath) || path.equals(autoscalerPath));
                    boolean change = "PATCH".equals(request.method()) && path.equals(deploymentPath) && request.body() != null
                            && String.valueOf(request.body().contentType()).startsWith(PATCH_TYPE);
                    if (!(read || change) || !to.isHttps() || !host.equalsIgnoreCase(to.host()) || port != to.port())
                        throw new IOException("Request is outside the approved Deployment.");
                    Response response = chain.proceed(request.newBuilder().header("Authorization", "Bearer " + token).build());
                    if (response.body() == null) return response;
                    try (ResponseBody body = response.body()) {
                        byte[] data = body.byteStream().readNBytes(ReadOnlyHttp.MAX_BYTES + 1);
                        if (data.length > ReadOnlyHttp.MAX_BYTES) throw new ReadOnlyHttp.ResponseLimitException();
                        return response.newBuilder().body(ResponseBody.create(data, body.contentType())).build();
                    }
                }).build();
        api.setHttpClient(http);
        return api;
    }
}
