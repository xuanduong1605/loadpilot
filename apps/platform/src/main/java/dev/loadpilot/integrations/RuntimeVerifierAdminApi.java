package dev.loadpilot.integrations;

import dev.loadpilot.integrations.k6.RuntimeVerifierStore;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

/**
 * Operator API for enrolling, inspecting, rotating credentials on, and removing automatic
 * signed runtime verifier workers. Credential-issuing writes require secure transport.
 */
@RestController
@RequestMapping("/api/integrations/runtime-verifiers")
public class RuntimeVerifierAdminApi {
    private final RuntimeVerifierStore store;

    public RuntimeVerifierAdminApi(RuntimeVerifierStore store) {
        this.store = store;
    }

    @GetMapping
    public List<RuntimeVerifierStore.WorkerView> list() {
        return store.list();
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    public RuntimeVerifierStore.EnrolledResult enroll(
            @Valid @RequestBody RuntimeVerifierStore.EnrollRequest request,
            HttpServletRequest http,
            Authentication auth) {
        TransportGuards.requireSecureTransport(http);
        return store.enroll(request, actor(auth));
    }

    @PutMapping("/{workerId}")
    public RuntimeVerifierStore.WorkerView update(
            @PathVariable String workerId,
            @Valid @RequestBody RuntimeVerifierStore.UpdateRequest request,
            HttpServletRequest http,
            Authentication auth) {
        TransportGuards.requireSecureTransport(http);
        return store.update(workerId, request, actor(auth));
    }

    @PostMapping("/{workerId}/rotate-token")
    public RuntimeVerifierStore.EnrolledResult rotateToken(
            @PathVariable String workerId,
            HttpServletRequest http,
            Authentication auth) {
        TransportGuards.requireSecureTransport(http);
        return store.rotateToken(workerId, actor(auth));
    }

    @DeleteMapping("/{workerId}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void remove(
            @PathVariable String workerId,
            HttpServletRequest http,
            Authentication auth) {
        TransportGuards.requireSecureTransport(http);
        store.remove(workerId, actor(auth));
    }

    private static String actor(Authentication auth) {
        return auth == null ? "operator" : auth.getName();
    }
}
