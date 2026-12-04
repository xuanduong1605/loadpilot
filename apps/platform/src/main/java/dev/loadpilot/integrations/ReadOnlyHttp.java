package dev.loadpilot.integrations;

import io.kubernetes.client.openapi.ApiClient;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.TimeUnit;
import okhttp3.*;

/** One destination, fixed DNS resolution, validated TLS and bounded GET responses. */
public final class ReadOnlyHttp implements AutoCloseable {
    public static final int MAX_BYTES = 2 * 1024 * 1024;
    private static final String SELF_IDENTITY = "/apis/authentication.k8s.io/v1/selfsubjectreviews";
    private static final String SELF_ACCESS = "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews";
    private final ApiClient api;
    private final OkHttpClient http;
    private final String token;
    private final String base;
    public ReadOnlyHttp(EndpointPolicy policy, String base, String ca, String token, boolean tls) throws IOException {
        this(policy, base, ca, token, tls, null, false);
    }
    ReadOnlyHttp(EndpointPolicy policy, String base, String ca, String token, boolean tls,
                 List<InetAddress> pinned, boolean allowSelfReviews) throws IOException {
        URI uri = policy.validate(base, tls);
        String host = uri.getHost().replace("[", "").replace("]", "");
        List<InetAddress> addresses = pinned == null ? policy.resolve(host) : policy.check(pinned);
        this.token = token;
        this.base = base.replaceAll("/+$", "");
        api = new ApiClient().setBasePath(this.base);
        OkHttpClient built = null;
        try {
            if (!ca.isBlank()) api.setSslCaCert(new ByteArrayInputStream(ca.getBytes(StandardCharsets.US_ASCII)));
            api.setApiKey(token); api.setApiKeyPrefix("Bearer");
            built = api.getHttpClient().newBuilder().proxy(Proxy.NO_PROXY).followRedirects(false).followSslRedirects(false)
                    .retryOnConnectionFailure(false).connectTimeout(3, TimeUnit.SECONDS).readTimeout(5, TimeUnit.SECONDS)
                    .callTimeout(6, TimeUnit.SECONDS).dns(requested -> {
                        if (!host.equalsIgnoreCase(requested)) throw new UnknownHostException("Destination changed");
                        return addresses;
                    }).addInterceptor(chain -> {
                        HttpUrl destination = chain.request().url();
                        int port = uri.getPort() < 0 ? "https".equals(uri.getScheme()) ? 443 : 80 : uri.getPort();
                        boolean selfReview = allowSelfReviews && "POST".equals(chain.request().method())
                                && destination.query() == null
                                && (destination.encodedPath().equals(SELF_IDENTITY) || destination.encodedPath().equals(SELF_ACCESS));
                        if ((!"GET".equals(chain.request().method()) && !selfReview) || !host.equalsIgnoreCase(destination.host())
                                || port != destination.port() || !uri.getScheme().equals(destination.scheme()))
                            throw new IOException("Read-only destination policy rejected request");
                        Response response = chain.proceed(chain.request());
                        if (response.body() == null) return response;
                        try (ResponseBody body = response.body()) {
                            if (body.contentLength() > MAX_BYTES) throw new ResponseLimitException();
                            byte[] data = body.byteStream().readNBytes(MAX_BYTES + 1);
                            if (data.length > MAX_BYTES) throw new ResponseLimitException();
                            return response.newBuilder().body(ResponseBody.create(data, body.contentType())).build();
                        }
                    }).build();
            http = built;
            api.setHttpClient(http);
        } catch (RuntimeException failure) {
            OkHttpClient toClose = built != null ? built : api.getHttpClient();
            if (toClose != null) {
                toClose.connectionPool().evictAll();
                toClose.dispatcher().executorService().shutdown();
            }
            throw failure;
        }
    }
    public ApiClient api() { return api; }
    public record Result(int status, String body) {}
    public Result get(String url) throws IOException {
        return send(new Request.Builder().url(url).get());
    }
    Result reviewIdentity(String json) throws IOException { return review(SELF_IDENTITY, json); }
    Result reviewAccess(String json) throws IOException { return review(SELF_ACCESS, json); }
    private Result review(String path, String json) throws IOException {
        return send(new Request.Builder().url(base + path).post(RequestBody.create(json, MediaType.get("application/json"))));
    }
    private Result send(Request.Builder request) throws IOException {
        request.header("Accept", "application/json");
        if (!token.isEmpty()) request.header("Authorization", "Bearer " + token);
        try (Response response = http.newCall(request.build()).execute()) {
            return new Result(response.code(), response.body() == null ? "" : response.body().string());
        }
    }
    @Override public void close() { http.connectionPool().evictAll(); http.dispatcher().executorService().shutdown(); }
    public static final class ResponseLimitException extends IOException {}
}
