package dev.loadpilot.integrations.k6;

import io.kubernetes.client.openapi.ApiClient;
import java.io.IOException;
import java.net.URI;
import java.time.Duration;
import okhttp3.*;
import okio.*;

/** Shared bounds for exclusive, preflighted worker clients. */
final class KubernetesWorkerTransport {
    static final long DEFAULT_MAX_RESPONSE_BYTES = 262_144L;
    static final Duration DEFAULT_TIMEOUT = Duration.ofSeconds(2);

    private static final class BoundResponseInterceptor implements Interceptor {
        private final long maxBytes;

        BoundResponseInterceptor(long maxBytes) {
            this.maxBytes = maxBytes;
        }

        @Override public Response intercept(Chain chain) throws IOException {
            var response=chain.proceed(chain.request());var body=response.body();
            if(body==null) return response;
            if(body.contentLength()>maxBytes) { response.close();throw new IOException("Worker response too large."); }
            var source=new ForwardingSource(body.source()) {
                long consumed;
                @Override public long read(Buffer sink,long amount) throws IOException {
                    long count=super.read(sink,Math.min(amount,maxBytes+1-consumed));
                    if(count>0 && (consumed+=count)>maxBytes) throw new IOException("Worker response too large.");return count;
                }
            };
            return response.newBuilder().body(new ResponseBody() {
                final BufferedSource bounded=Okio.buffer(source);
                @Override public MediaType contentType() { return body.contentType(); }
                @Override public long contentLength() { return body.contentLength(); }
                @Override public BufferedSource source() { return bounded; }
            }).build();
        }
    }
    private static final BoundResponseInterceptor DEFAULT_INTERCEPTOR = new BoundResponseInterceptor(DEFAULT_MAX_RESPONSE_BYTES);
    private KubernetesWorkerTransport() {}
    static ApiClient bound(ApiClient ownedClient) {
        return bound(ownedClient, DEFAULT_MAX_RESPONSE_BYTES, DEFAULT_TIMEOUT);
    }
    static ApiClient bound(ApiClient ownedClient, long maxResponseBytes, Duration timeout) {
        if(maxResponseBytes<=0 || timeout==null || timeout.isNegative() || timeout.isZero())
            throw new IllegalArgumentException("Positive worker transport bounds are required.");
        URI uri=URI.create(ownedClient.getBasePath());
        if(!"https".equals(uri.getScheme()) || uri.getHost()==null || uri.getUserInfo()!=null || uri.getRawQuery()!=null || uri.getRawFragment()!=null || !ownedClient.isVerifyingSsl())
            throw new IllegalArgumentException("Worker collection requires a TLS-verified scoped client.");
        ApiClient client=ownedClient;
        client.setDebugging(false);
        if(client.getHttpClient().interceptors().stream().anyMatch(i -> i instanceof BoundResponseInterceptor)) {
            return client;
        }
        var interceptor = maxResponseBytes == DEFAULT_MAX_RESPONSE_BYTES ? DEFAULT_INTERCEPTOR : new BoundResponseInterceptor(maxResponseBytes);
        client.setHttpClient(client.getHttpClient().newBuilder().callTimeout(timeout).connectTimeout(DEFAULT_TIMEOUT).readTimeout(timeout)
                .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false).addInterceptor(interceptor).build());
        return client;
    }
}
