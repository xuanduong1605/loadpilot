package dev.loadpilot.integrations;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.util.List;
import java.util.concurrent.Semaphore;
import javax.net.ssl.SSLException;
import org.springframework.stereotype.Service;

/**
 * Verifies read-only Kubernetes inspection ServiceAccount identity, namespace-scoped read permissions,
 * and self-only TokenRequest renewal capability using SelfSubjectReview and SelfSubjectAccessReview.
 * Confers no authority and creates no cluster objects.
 */
@Service
public class InspectionCredentialVerifier {
    public record Identity(
            String accountName,
            String accountUid,
            String accountNamespace,
            String serviceAccountName,
            boolean selfRenewable,
            boolean podMetricsAllowed,
            boolean servicesListAllowed,
            Boolean prometheusProxyAllowed) {
        public Identity(
                String accountName, String accountUid, String accountNamespace, String serviceAccountName,
                boolean selfRenewable, boolean podMetricsAllowed, boolean servicesListAllowed) {
            this(accountName, accountUid, accountNamespace, serviceAccountName,
                    selfRenewable, podMetricsAllowed, servicesListAllowed, null);
        }
    }

    public enum State {
        READY("Inspection ServiceAccount identity and read-only permissions verified."),
        NOT_CONFIGURED("Configure a Kubernetes API endpoint and a scoped read-only ServiceAccount token."),
        CREDENTIAL_UNAVAILABLE("The saved inspection token could not be read. Check connection encryption or replace the token."),
        SCOPE_DENIED("The inspection endpoint is outside the approved destination allowlist."),
        AUTHENTICATION_FAILED("Kubernetes rejected the inspection token. Check its cluster, audience, and expiration."),
        PERMISSION_DENIED("The inspection ServiceAccount lacks required read-only permissions or cannot use Kubernetes self-reviews."),
        RENEWAL_PERMISSION_DENIED("The inspection ServiceAccount lacks Kubernetes RBAC to renew its own token."),
        IDENTITY_MISMATCH("Use a scoped Kubernetes ServiceAccount token for read-only inspection."),
        TLS_FAILED("The Kubernetes API TLS handshake failed. Check the tunnel, certificate hostname, and CA."),
        UNREACHABLE("The Kubernetes API did not respond. Check the cluster endpoint or tunnel."),
        INVALID_RESPONSE("The Kubernetes API returned an invalid or unsupported review response."),
        BUSY("Inspection credential checks are busy. Try again.");

        private final String message;
        State(String message) { this.message = message; }
        public String message() { return message; }
    }

    public static final class Failure extends RuntimeException {
        private final State state;
        public Failure(State state) { this(state, state.message()); }
        public Failure(State state, String message) { super(message); this.state = state; }
        public State state() { return state; }
    }

    private record Permission(String group, String resource, String subresource, String verb, boolean required) {}

    private static final String DNS_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
    private static final String SA_NAME = "[a-z0-9][a-z0-9.-]{0,252}";
    private static final List<Permission> CORE_READ_PERMISSIONS = List.of(
            new Permission("apps", "deployments", "", "get", true),
            new Permission("apps", "replicasets", "", "list", true),
            new Permission("", "pods", "", "list", true));

    private final EndpointPolicy policy;
    private final ObjectMapper json;
    private final Semaphore capacity = new Semaphore(6);

    public InspectionCredentialVerifier(EndpointPolicy policy, ObjectMapper json) {
        this.policy = policy;
        this.json = json;
    }

    public Identity verify(String url, String ca, String token, String targetNamespace) {
        return verify(url, ca, token, targetNamespace, null, null);
    }

    public Identity verify(String url, String ca, String token, String targetNamespace, String deploymentName) {
        return verify(url, ca, token, targetNamespace, deploymentName, null);
    }

    Identity verifyForSave(
            String kubernetesUrl, String kubernetesCa, String kubernetesToken,
            String prometheusUrl, String prometheusAuthMode,
            String targetNamespace, String deploymentName,
            String expectedServiceAccount, String expectedServiceAccountUid) {
        if (kubernetesToken == null || kubernetesToken.isBlank()) throw ConnectionProblem.invalid();
        String endpoint = ConnectionStore.validateClusterEndpoint(policy, kubernetesUrl.trim(), kubernetesCa.trim());
        ConnectionStore.SharedPrometheusProxy sharedProxy = null;
        if ("SHARED_KUBERNETES".equals(prometheusAuthMode)) {
            ConnectionStore.validatePrometheusAuthMode(prometheusAuthMode, endpoint, prometheusUrl.trim());
            sharedProxy = ConnectionStore.parseSharedPrometheusProxy(prometheusUrl.trim());
        }
        try {
            Identity verified = verify(endpoint, kubernetesCa.trim(), kubernetesToken.trim(),
                    targetNamespace, deploymentName, sharedProxy);
            assertExpectedIdentity(verified, targetNamespace, expectedServiceAccount, expectedServiceAccountUid);
            return verified;
        } catch (Failure failure) {
            throw new ConnectionProblem(failure.state() == State.BUSY ? 429 : 422,
                    "INSPECTION_" + failure.state().name(), failure.getMessage());
        }
    }

    Identity verify(String url, String ca, String token, String targetNamespace, String deploymentName,
                    ConnectionStore.SharedPrometheusProxy sharedProxy) {
        if (targetNamespace == null || !targetNamespace.matches(DNS_LABEL)) {
            throw new Failure(State.SCOPE_DENIED, "Invalid target namespace for inspection verification.");
        }
        if (token == null || token.isBlank()) {
            throw new Failure(State.AUTHENTICATION_FAILED);
        }
        if (!capacity.tryAcquire()) throw new Failure(State.BUSY);
        try (var transport = new ReadOnlyHttp(policy, url, ca == null ? "" : ca, token, true, null, true)) {
            long deadline = System.nanoTime() + 8_000_000_000L;
            var identityReq = json.createObjectNode()
                    .put("apiVersion", "authentication.k8s.io/v1")
                    .put("kind", "SelfSubjectReview");
            JsonNode subject = parseStatus(transport.reviewIdentity(identityReq.toString())).path("userInfo");
            String username = subject.path("username").asText("");
            String uid = subject.path("uid").asText("");
            ParsedServiceAccount parsed = parseServiceAccount(username);
            if (parsed == null || !uid.matches("[A-Za-z0-9._:-]{1,128}")) {
                throw new Failure(State.IDENTITY_MISMATCH);
            }

            // Verify required read-only inspection permissions in targetNamespace.
            for (var perm : CORE_READ_PERMISSIONS) {
                if (System.nanoTime() >= deadline) throw new Failure(State.UNREACHABLE);
                String nameFilter = "deployments".equals(perm.resource()) && deploymentName != null && !deploymentName.isBlank()
                        ? deploymentName : null;
                boolean allowed = checkAccess(transport, targetNamespace, perm.group(), perm.resource(),
                        perm.subresource(), perm.verb(), nameFilter);
                if (!allowed && nameFilter != null) {
                    // Fallback check without name filter if role grants namespace-wide get.
                    allowed = checkAccess(transport, targetNamespace, perm.group(), perm.resource(),
                            perm.subresource(), perm.verb(), null);
                }
                if (!allowed) {
                    throw new Failure(State.PERMISSION_DENIED,
                            "The inspection ServiceAccount lacks Kubernetes permission to " + perm.verb()
                                    + " " + perm.resource() + " in namespace " + targetNamespace + ".");
                }
            }

            if (System.nanoTime() >= deadline) throw new Failure(State.UNREACHABLE);
            boolean servicesListAllowed = checkAccess(transport, targetNamespace, "", "services", "", "list", null);

            if (System.nanoTime() >= deadline) throw new Failure(State.UNREACHABLE);
            boolean podMetricsAllowed = checkAccess(transport, targetNamespace, "metrics.k8s.io", "pods", "", "list", null);

            if (System.nanoTime() >= deadline) throw new Failure(State.UNREACHABLE);
            boolean selfRenewable = checkAccess(transport, parsed.namespace(), "", "serviceaccounts", "token",
                    "create", parsed.name());

            Boolean prometheusProxyAllowed = null;
            if (sharedProxy != null) {
                if (System.nanoTime() >= deadline) throw new Failure(State.UNREACHABLE);
                String proxyResourceName = stripProxyScheme(sharedProxy.serviceTarget());
                prometheusProxyAllowed = checkAccess(transport, sharedProxy.namespace(), "", "services", "proxy",
                        "get", proxyResourceName);
                if (!prometheusProxyAllowed && !proxyResourceName.equals(sharedProxy.serviceTarget())) {
                    prometheusProxyAllowed = checkAccess(transport, sharedProxy.namespace(), "", "services", "proxy",
                            "get", sharedProxy.serviceTarget());
                }
            }

            return new Identity(username, uid, parsed.namespace(), parsed.name(),
                    selfRenewable, podMetricsAllowed, servicesListAllowed, prometheusProxyAllowed);
        } catch (Failure known) {
            throw known;
        } catch (SSLException tls) {
            throw new Failure(State.TLS_FAILED);
        } catch (JsonProcessingException | ReadOnlyHttp.ResponseLimitException invalid) {
            throw new Failure(State.INVALID_RESPONSE);
        } catch (IOException unreachable) {
            throw new Failure(State.UNREACHABLE);
        } catch (ConnectionProblem denied) {
            throw new Failure(State.SCOPE_DENIED, denied.getMessage());
        } finally {
            capacity.release();
        }
    }

    static void assertExpectedIdentity(Identity actual, String targetNamespace,
                                       String expectedServiceAccount, String expectedServiceAccountUid) {
        if (actual == null) throw new Failure(State.IDENTITY_MISMATCH);
        if (expectedServiceAccount != null && !expectedServiceAccount.isBlank()) {
            String expected = expectedServiceAccount.trim();
            boolean matches = expected.startsWith("system:serviceaccount:")
                    ? expected.equals(actual.accountName())
                    : (targetNamespace.equals(actual.accountNamespace()) && expected.equals(actual.serviceAccountName()));
            if (!matches) {
                throw new Failure(State.IDENTITY_MISMATCH,
                        "Authenticated Kubernetes ServiceAccount does not match the imported bundle identity or project namespace.");
            }
        }
        if (expectedServiceAccountUid != null && !expectedServiceAccountUid.isBlank()) {
            if (!expectedServiceAccountUid.trim().equals(actual.accountUid())) {
                throw new Failure(State.IDENTITY_MISMATCH,
                        "Authenticated Kubernetes ServiceAccount UID does not match the imported bundle.");
            }
        }
    }

    private static String stripProxyScheme(String serviceTarget) {
        if (serviceTarget.startsWith("http:")) return serviceTarget.substring("http:".length());
        if (serviceTarget.startsWith("https:")) return serviceTarget.substring("https:".length());
        return serviceTarget;
    }

    private boolean checkAccess(ReadOnlyHttp transport, String namespace, String group, String resource,
                                String subresource, String verb, String resourceName) throws IOException {
        var request = json.createObjectNode()
                .put("apiVersion", "authorization.k8s.io/v1")
                .put("kind", "SelfSubjectAccessReview");
        var attrs = request.putObject("spec").putObject("resourceAttributes")
                .put("namespace", namespace)
                .put("verb", verb)
                .put("group", group)
                .put("resource", resource);
        if (subresource != null && !subresource.isEmpty()) attrs.put("subresource", subresource);
        if (resourceName != null && !resourceName.isEmpty()) attrs.put("name", resourceName);
        JsonNode status = parseStatus(transport.reviewAccess(request.toString()));
        if (!status.path("allowed").isBoolean() || !status.path("evaluationError").asText("").isEmpty()) {
            throw new Failure(State.INVALID_RESPONSE);
        }
        return status.path("allowed").booleanValue();
    }

    private JsonNode parseStatus(ReadOnlyHttp.Result result) throws JsonProcessingException {
        if (result.status() == 401) throw new Failure(State.AUTHENTICATION_FAILED);
        if (result.status() == 403) throw new Failure(State.PERMISSION_DENIED);
        if (result.status() == 429) throw new Failure(State.BUSY);
        if (result.status() >= 500) throw new Failure(State.UNREACHABLE);
        if (result.status() != 200 && result.status() != 201) throw new Failure(State.INVALID_RESPONSE);
        JsonNode reply = json.readTree(result.body());
        if (reply == null || !reply.path("status").isObject()) throw new Failure(State.INVALID_RESPONSE);
        return reply.path("status");
    }

    private record ParsedServiceAccount(String namespace, String name) {}

    static ParsedServiceAccount parseServiceAccount(String username) {
        if (username == null || !username.startsWith("system:serviceaccount:")) return null;
        String rest = username.substring("system:serviceaccount:".length());
        int colon = rest.indexOf(':');
        if (colon <= 0 || colon >= rest.length() - 1 || rest.indexOf(':', colon + 1) >= 0) return null;
        String ns = rest.substring(0, colon);
        String name = rest.substring(colon + 1);
        if (!ns.matches(DNS_LABEL) || !name.matches(SA_NAME)) return null;
        return new ParsedServiceAccount(ns, name);
    }
}
