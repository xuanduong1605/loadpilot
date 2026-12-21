package dev.loadpilot.integrations;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.kubernetes.client.openapi.ApiClient;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.InetAddress;
import java.net.Proxy;
import java.net.URI;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.List;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.SSLException;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * Bounded, endpoint-allowlisted, TLS/CA-pinned client for Kubernetes ServiceAccount TokenRequest
 * (POST /api/v1/namespaces/{ns}/serviceaccounts/{sa}/token). Shared by worker and inspection renewers.
 */
final class KubernetesTokenRequester {
    private static final int MAX_RESPONSE_BYTES = 64 * 1024;
    private static final MediaType JSON_MEDIA = MediaType.get("application/json");

    record MintedToken(String token, Instant expiresAt) {
        @Override public String toString() { return "MintedToken[credentials=redacted]"; }
    }

    enum ErrorKind {
        SCOPE_DENIED,
        AUTHENTICATION_FAILED,
        PERMISSION_DENIED,
        BUSY,
        UNREACHABLE,
        TLS_FAILED,
        INVALID_RESPONSE,
        IDENTITY_MISMATCH
    }

    static final class RequestFailure extends RuntimeException {
        private final ErrorKind kind;
        private final Integer retryAfterSeconds;

        RequestFailure(ErrorKind kind, String message) {
            this(kind, message, null);
        }

        RequestFailure(ErrorKind kind, String message, Integer retryAfterSeconds) {
            super(message);
            this.kind = kind;
            this.retryAfterSeconds = retryAfterSeconds;
        }

        ErrorKind kind() { return kind; }
        Integer retryAfterSeconds() { return retryAfterSeconds; }
    }

    private KubernetesTokenRequester() {}

    static MintedToken request(
            EndpointPolicy policy,
            ObjectMapper json,
            Clock clock,
            String url,
            String ca,
            String currentToken,
            String saNamespace,
            String saName,
            long durationSeconds,
            List<InetAddress> pinned,
            String scopeLabel) {
        if (saNamespace == null || !saNamespace.matches("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
                || saName == null || !saName.matches("[a-z0-9][a-z0-9.-]{0,252}")) {
            throw new RequestFailure(ErrorKind.IDENTITY_MISMATCH,
                    "Saved " + scopeLabel + " ServiceAccount identity is invalid for token renewal.");
        }
        URI uri;
        List<InetAddress> addresses;
        try {
            uri = policy.validate(url, true);
            if (uri.getPath() != null && !uri.getPath().isEmpty() && !"/".equals(uri.getPath())) {
                throw ConnectionProblem.invalid();
            }
            String host = uri.getHost().replace("[", "").replace("]", "");
            addresses = pinned == null ? policy.resolve(host) : policy.check(pinned);
        } catch (ConnectionProblem denied) {
            throw new RequestFailure(ErrorKind.SCOPE_DENIED, denied.getMessage());
        } catch (IOException unresolved) {
            throw new RequestFailure(ErrorKind.UNREACHABLE,
                    "Could not resolve the Kubernetes API endpoint during " + scopeLabel + " token renewal.");
        }

        String host = uri.getHost().replace("[", "").replace("]", "");
        int port = uri.getPort() < 0 ? 443 : uri.getPort();
        String base = url.replaceAll("/+$", "");
        String expectedPath = "/api/v1/namespaces/" + saNamespace + "/serviceaccounts/" + saName + "/token";

        ApiClient api = new ApiClient().setBasePath(base);
        OkHttpClient http = null;
        try {
            if (ca != null && !ca.isBlank()) {
                api.setSslCaCert(new ByteArrayInputStream(ca.getBytes(StandardCharsets.US_ASCII)));
            }
            http = api.getHttpClient().newBuilder()
                    .proxy(Proxy.NO_PROXY)
                    .followRedirects(false)
                    .followSslRedirects(false)
                    .retryOnConnectionFailure(false)
                    .connectTimeout(3, TimeUnit.SECONDS)
                    .readTimeout(5, TimeUnit.SECONDS)
                    .callTimeout(6, TimeUnit.SECONDS)
                    .dns(requested -> {
                        if (!host.equalsIgnoreCase(requested)) {
                            throw new UnknownHostException("Token renewal destination changed");
                        }
                        return addresses;
                    })
                    .addInterceptor(chain -> {
                        HttpUrl destination = chain.request().url();
                        if (!"POST".equals(chain.request().method())
                                || !"https".equals(destination.scheme())
                                || !host.equalsIgnoreCase(destination.host())
                                || port != destination.port()
                                || destination.query() != null
                                || !expectedPath.equals(destination.encodedPath())) {
                            throw new IOException("Token renewal request scope rejected");
                        }
                        Response response = chain.proceed(chain.request());
                        if (response.body() == null) return response;
                        try (ResponseBody body = response.body()) {
                            if (body.contentLength() > MAX_RESPONSE_BYTES) {
                                throw new ReadOnlyHttp.ResponseLimitException();
                            }
                            byte[] data = body.byteStream().readNBytes(MAX_RESPONSE_BYTES + 1);
                            if (data.length > MAX_RESPONSE_BYTES) {
                                throw new ReadOnlyHttp.ResponseLimitException();
                            }
                            return response.newBuilder().body(ResponseBody.create(data, body.contentType())).build();
                        }
                    })
                    .build();

            var payload = json.createObjectNode()
                    .put("apiVersion", "authentication.k8s.io/v1")
                    .put("kind", "TokenRequest");
            payload.putObject("spec").put("expirationSeconds", durationSeconds);

            Request request = new Request.Builder()
                    .url(base + expectedPath)
                    .header("Accept", "application/json")
                    .header("Authorization", "Bearer " + currentToken)
                    .post(RequestBody.create(payload.toString(), JSON_MEDIA))
                    .build();

            try (Response response = http.newCall(request).execute()) {
                int status = response.code();
                String bodyText = response.body() == null ? "" : response.body().string();
                if (status == 401) {
                    throw new RequestFailure(ErrorKind.AUTHENTICATION_FAILED,
                            "Kubernetes rejected the current " + scopeLabel + " token during renewal (HTTP 401). Re-authorize with a fresh bootstrap token.");
                }
                if (status == 403) {
                    throw new RequestFailure(ErrorKind.PERMISSION_DENIED,
                            "The " + scopeLabel + " ServiceAccount lacks Kubernetes RBAC to create tokens for itself ("
                                    + "resources: [serviceaccounts/token], resourceNames: [" + saName
                                    + "], verbs: [create] in namespace " + saNamespace + ").");
                }
                if (status == 429) {
                    Integer retryAfter = parseRetryAfter(response.header("Retry-After"));
                    throw new RequestFailure(ErrorKind.BUSY,
                            "Kubernetes API rate-limited token renewal (HTTP 429). Automatic retry is scheduled.",
                            retryAfter);
                }
                if (status >= 300 && status < 400) {
                    throw new RequestFailure(ErrorKind.SCOPE_DENIED,
                            "Kubernetes API attempted a redirect during token renewal; request aborted.");
                }
                if (status >= 500) {
                    throw new RequestFailure(ErrorKind.UNREACHABLE,
                            "Kubernetes API returned HTTP " + status + " during token renewal. Automatic retry is scheduled.");
                }
                if (status != 200 && status != 201) {
                    throw new RequestFailure(ErrorKind.INVALID_RESPONSE,
                            "Kubernetes API returned unexpected HTTP " + status + " during token renewal.");
                }

                return parseTokenResponse(json, clock, bodyText);
            }
        } catch (RequestFailure known) {
            throw known;
        } catch (SSLException tls) {
            throw new RequestFailure(ErrorKind.TLS_FAILED,
                    "Kubernetes API TLS handshake failed during token renewal. Check the tunnel, certificate hostname, and CA.");
        } catch (JsonProcessingException | ReadOnlyHttp.ResponseLimitException invalid) {
            throw new RequestFailure(ErrorKind.INVALID_RESPONSE,
                    "Kubernetes API returned an invalid or oversized TokenRequest response.");
        } catch (IOException unreachable) {
            throw new RequestFailure(ErrorKind.UNREACHABLE,
                    "Kubernetes API did not respond during token renewal. Automatic retry is scheduled.");
        } catch (RuntimeException tlsConfig) {
            throw new RequestFailure(ErrorKind.TLS_FAILED,
                    "Kubernetes API TLS configuration failed during token renewal.");
        } finally {
            OkHttpClient toClose = http != null ? http : api.getHttpClient();
            if (toClose != null) {
                toClose.connectionPool().evictAll();
                toClose.dispatcher().executorService().shutdown();
            }
        }
    }

    private static MintedToken parseTokenResponse(ObjectMapper json, Clock clock, String bodyText)
            throws JsonProcessingException {
        JsonNode root = json.readTree(bodyText);
        if (root == null || !root.path("status").isObject()) {
            throw new RequestFailure(ErrorKind.INVALID_RESPONSE,
                    "Kubernetes TokenRequest response is missing status metadata.");
        }
        JsonNode status = root.path("status");
        String token = status.path("token").asText("");
        if (token.isEmpty() || token.length() > 8192 || !token.matches("[A-Za-z0-9._~+/=\\-]+")) {
            throw new RequestFailure(ErrorKind.INVALID_RESPONSE,
                    "Kubernetes TokenRequest returned an empty or malformed token.");
        }
        Instant jwtExp = JwtExpiry.extractExpiry(token);
        Instant statusExp = null;
        String rawTimestamp = status.path("expirationTimestamp").asText("");
        if (!rawTimestamp.isBlank()) {
            try {
                statusExp = Instant.parse(rawTimestamp);
            } catch (DateTimeParseException ignored) {
                statusExp = null;
            }
        }
        Instant expiresAt;
        if (jwtExp != null && statusExp != null) {
            expiresAt = jwtExp.isBefore(statusExp) ? jwtExp : statusExp;
        } else {
            expiresAt = statusExp != null ? statusExp : jwtExp;
        }
        if (expiresAt == null || !expiresAt.isAfter(clock.instant())) {
            throw new RequestFailure(ErrorKind.INVALID_RESPONSE,
                    "Kubernetes TokenRequest returned an already-expired or undated token.");
        }
        return new MintedToken(token, expiresAt);
    }

    private static Integer parseRetryAfter(String header) {
        if (header == null || header.isBlank()) return null;
        try {
            int seconds = Integer.parseInt(header.trim());
            return seconds > 0 ? Math.min(seconds, 600) : null;
        } catch (NumberFormatException ignored) {
            return null;
        }
    }
}
