package dev.loadpilot.integrations;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.util.List;
import java.util.concurrent.Semaphore;
import javax.net.ssl.SSLException;
import org.springframework.stereotype.Service;

/** Asks the cluster what a token may do. Refuses a token that cannot change the Deployment, and one that can do more. */
@Service
public class ChangeAccessVerifier {
    public enum State { READY, NOT_CONFIGURED, STALE, EXPIRED, UNAVAILABLE, AUTHENTICATION_FAILED, PERMISSION_MISSING, TOO_BROAD, IDENTITY_REFUSED, TLS_FAILED, UNREACHABLE, INVALID_RESPONSE, BUSY }

    public record Identity(String name, String uid) {}

    public static final class Failure extends RuntimeException {
        private final State state;
        Failure(State state, String message) { super(message); this.state = state; }
        public State state() { return state; }
    }

    /** {@code named} limits the question to the registered Deployment; {@code everywhere} asks for all namespaces. */
    private record Permission(String verb, String group, String resource, boolean named, boolean everywhere, String text) {}

    private static final List<Permission> REQUIRED = List.of(
            new Permission("get", "apps", "deployments", true, false, "read this Deployment"),
            new Permission("patch", "apps", "deployments", true, false, "change this Deployment"),
            new Permission("list", "autoscaling", "horizontalpodautoscalers", false, false, "list autoscalers in this namespace"));
    private static final List<Permission> REFUSED = List.of(
            new Permission("patch", "apps", "deployments", false, false, "change other Deployments"),
            new Permission("patch", "apps", "deployments", true, true, "change Deployments in other namespaces"),
            new Permission("update", "apps", "deployments", false, false, "replace Deployments"),
            new Permission("create", "apps", "deployments", false, false, "create Deployments"),
            new Permission("delete", "apps", "deployments", true, false, "delete this Deployment"),
            new Permission("create", "", "pods", false, false, "create Pods"),
            new Permission("create", "batch", "jobs", false, false, "create Jobs"),
            new Permission("get", "", "secrets", false, false, "read Secrets"),
            new Permission("create", "rbac.authorization.k8s.io", "rolebindings", false, false, "grant permissions"));

    private final EndpointPolicy policy;
    private final ObjectMapper json;
    private final Semaphore capacity = new Semaphore(4);

    public ChangeAccessVerifier(EndpointPolicy policy, ObjectMapper json) {
        this.policy = policy;
        this.json = json;
    }

    public Identity verify(String url, String ca, String token, String namespace, String deployment) {
        if (!capacity.tryAcquire()) throw new Failure(State.BUSY, "Access checks are busy. Try again.");
        try (var transport = new ReadOnlyHttp(policy, url, ca, token, true, null, true)) {
            long deadline = System.nanoTime() + 12_000_000_000L;
            var review = json.createObjectNode().put("apiVersion", "authentication.k8s.io/v1").put("kind", "SelfSubjectReview");
            var user = status(transport.reviewIdentity(review.toString())).path("userInfo");
            String name = user.path("username").asText();
            String uid = user.path("uid").asText();
            if (!name.matches("system:serviceaccount:" + java.util.regex.Pattern.quote(namespace) + ":[a-z0-9][a-z0-9.-]{0,252}")
                    || !uid.matches("[A-Za-z0-9._:-]{1,128}"))
                throw new Failure(State.IDENTITY_REFUSED, "Use a ServiceAccount from the service's own namespace.");
            for (var permission : REQUIRED)
                if (!allowed(transport, permission, namespace, deployment, deadline))
                    throw new Failure(State.PERMISSION_MISSING, "This account may not " + permission.text() + ".");
            for (var permission : REFUSED)
                if (allowed(transport, permission, namespace, deployment, deadline))
                    throw new Failure(State.TOO_BROAD, "This account can also " + permission.text() + ". Use an account limited to this Deployment.");
            return new Identity(name, uid);
        } catch (SSLException failure) {
            throw new Failure(State.TLS_FAILED, "The cluster certificate could not be verified.");
        } catch (JsonProcessingException | ReadOnlyHttp.ResponseLimitException failure) {
            throw invalid();
        } catch (IOException failure) {
            throw new Failure(State.UNREACHABLE, "The cluster did not respond.");
        } catch (ConnectionProblem failure) {
            throw new Failure(State.UNREACHABLE, failure.getMessage());
        } finally {
            capacity.release();
        }
    }

    private boolean allowed(ReadOnlyHttp transport, Permission permission, String namespace, String deployment, long deadline)
            throws IOException {
        if (System.nanoTime() >= deadline) throw new Failure(State.UNREACHABLE, "The cluster took too long to answer.");
        var request = json.createObjectNode().put("apiVersion", "authorization.k8s.io/v1").put("kind", "SelfSubjectAccessReview");
        var attributes = request.putObject("spec").putObject("resourceAttributes").put("namespace", permission.everywhere() ? "" : namespace)
                .put("verb", permission.verb()).put("group", permission.group()).put("resource", permission.resource());
        if (permission.named()) attributes.put("name", deployment);
        var status = status(transport.reviewAccess(request.toString()));
        // An unclear answer must not count as "refused" when checking that the access is narrow.
        if (!status.path("allowed").isBoolean() || !status.path("evaluationError").asText().isEmpty()) throw invalid();
        return status.path("allowed").booleanValue();
    }

    private JsonNode status(ReadOnlyHttp.Result result) throws JsonProcessingException {
        if (result.status() == 401) throw new Failure(State.AUTHENTICATION_FAILED, "The cluster rejected this token. Check that it has not expired.");
        if (result.status() == 403) throw new Failure(State.PERMISSION_MISSING, "This account cannot check its own permissions.");
        if (result.status() == 429) throw new Failure(State.BUSY, "The cluster is busy. Try again.");
        if (result.status() >= 500) throw new Failure(State.UNREACHABLE, "The cluster is unavailable.");
        if (result.status() != 200 && result.status() != 201) throw invalid();
        var reply = json.readTree(result.body());
        if (reply == null || !reply.path("status").isObject()) throw invalid();
        return reply.path("status");
    }

    private static Failure invalid() { return new Failure(State.INVALID_RESPONSE, "The cluster returned an unexpected answer."); }
}
