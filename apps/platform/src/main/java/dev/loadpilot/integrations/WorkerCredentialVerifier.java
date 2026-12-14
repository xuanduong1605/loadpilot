package dev.loadpilot.integrations;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.InetAddress;
import java.time.Instant;
import java.util.List;
import java.util.concurrent.Semaphore;
import javax.net.ssl.SSLException;
import org.springframework.stereotype.Service;

/** Fixed Kubernetes self-reviews. The requests confer no authority and create no stored cluster objects. */
@Service
public class WorkerCredentialVerifier {
    public record Identity(String name, String uid) {}
    public enum State {
        READY("Worker authentication and required runner permissions passed."),
        NOT_CONFIGURED("Configure the worker endpoint and a scoped ServiceAccount token."),
        CREDENTIAL_UNAVAILABLE("The saved worker token could not be read. Check connection encryption or replace the token."),
        GRANT_STALE("The worker connection revision or endpoint differs from its execution grant."),
        SCOPE_DENIED("The worker connection is outside the approved execution scope."),
        AUTHENTICATION_FAILED("The worker API rejected the token. Check its cluster, audience and expiration."),
        PERMISSION_DENIED("The worker credential lacks required permissions or cannot use Kubernetes self-reviews."),
        IDENTITY_MISMATCH("Use the ServiceAccount from the approved runner namespace."),
        TLS_FAILED("The worker API TLS handshake failed. Check the tunnel, certificate hostname and CA."),
        UNREACHABLE("The worker API did not respond. Check the worker API tunnel and endpoint."),
        INVALID_RESPONSE("The worker API returned an invalid or unsupported review response."),
        BUSY("Worker connection checks are busy. Try again.");

        private final String message;
        State(String message) { this.message = message; }
        public String message() { return message; }
    }
    public record Check(State state, String message, Instant tokenExpiresAt, boolean expiringSoon) {
        public Check(State state) { this(state, state.message(), null, false); }
        public Check(State state, String message) { this(state, message, null, false); }
    }
    public static final class Failure extends RuntimeException {
        private final State state;
        Failure(State state) { this(state, state.message()); }
        Failure(State state, String message) { super(message); this.state = state; }
        public State state() { return state; }
    }
    private record Permission(String group, String resource, String subresource, List<String> verbs) {}
    private static final List<Permission> RUNNER_PERMISSIONS = List.of(
            new Permission("batch", "jobs", "", List.of("get", "create", "patch", "delete")),
            new Permission("", "configmaps", "", List.of("get", "create", "delete")),
            new Permission("networking.k8s.io", "networkpolicies", "", List.of("get", "list", "create", "delete")),
            new Permission("", "pods", "", List.of("get", "list")),
            new Permission("", "pods", "log", List.of("get")));

    private final EndpointPolicy policy;
    private final ObjectMapper json;
    private final Semaphore capacity = new Semaphore(4);

    public WorkerCredentialVerifier(EndpointPolicy policy, ObjectMapper json) {
        this.policy = policy;
        this.json = json;
    }

    public Identity verify(String url, String ca, String token, String namespace, List<InetAddress> pinned) {
        if (!capacity.tryAcquire()) throw new Failure(State.BUSY);
        try (var transport = new ReadOnlyHttp(policy, url, ca, token, true, pinned, true)) {
            long deadline = System.nanoTime() + 8_000_000_000L;
            var request = json.createObjectNode().put("apiVersion", "authentication.k8s.io/v1").put("kind", "SelfSubjectReview");
            JsonNode subject = response(transport.reviewIdentity(request.toString())).path("userInfo");
            String name = subject.path("username").asText();
            String uid = subject.path("uid").asText();
            String prefix = "system:serviceaccount:" + namespace + ":";
            if (!name.startsWith(prefix)
                    || !name.substring(prefix.length()).matches("[a-z0-9][a-z0-9.-]{0,252}")
                    || !uid.matches("[A-Za-z0-9._:-]{1,128}")) throw new Failure(State.IDENTITY_MISMATCH);
            checkPermissions(transport, namespace, deadline);
            return new Identity(name, uid);
        } catch (SSLException failure) {
            throw new Failure(State.TLS_FAILED);
        } catch (JsonProcessingException | ReadOnlyHttp.ResponseLimitException failure) {
            throw new Failure(State.INVALID_RESPONSE);
        } catch (IOException failure) {
            throw new Failure(State.UNREACHABLE);
        } catch (ConnectionProblem failure) {
            throw new Failure(State.SCOPE_DENIED);
        } finally {
            capacity.release();
        }
    }

    private void checkPermissions(ReadOnlyHttp transport, String namespace, long deadline) throws IOException {
        for (var permission : RUNNER_PERMISSIONS) {
            for (var verb : permission.verbs()) {
                if (System.nanoTime() >= deadline) throw new Failure(State.UNREACHABLE);
                var request = json.createObjectNode().put("apiVersion", "authorization.k8s.io/v1").put("kind", "SelfSubjectAccessReview");
                var attributes = request.putObject("spec").putObject("resourceAttributes").put("namespace", namespace)
                        .put("verb", verb).put("group", permission.group()).put("resource", permission.resource());
                if (!permission.subresource().isEmpty()) attributes.put("subresource", permission.subresource());
                var status = response(transport.reviewAccess(request.toString()));
                if (!status.path("allowed").isBoolean() || !status.path("evaluationError").asText().isEmpty())
                    throw new Failure(State.INVALID_RESPONSE);
                if (!status.path("allowed").booleanValue()) {
                    String resource = permission.resource() + (permission.subresource().isEmpty() ? "" : "/" + permission.subresource());
                    throw new Failure(State.PERMISSION_DENIED, "The worker ServiceAccount lacks Kubernetes permission to " + verb
                            + " " + resource + " in the runner namespace.");
                }
            }
        }
    }

    private JsonNode response(ReadOnlyHttp.Result result) throws JsonProcessingException {
        if (result.status() == 401) throw new Failure(State.AUTHENTICATION_FAILED);
        if (result.status() == 403) throw new Failure(State.PERMISSION_DENIED);
        if (result.status() == 429) throw new Failure(State.BUSY);
        if (result.status() >= 500) throw new Failure(State.UNREACHABLE);
        if (result.status() != 200 && result.status() != 201) throw new Failure(State.INVALID_RESPONSE);
        var reply = json.readTree(result.body());
        if (reply == null || !reply.path("status").isObject()) throw new Failure(State.INVALID_RESPONSE);
        return reply.path("status");
    }
}
