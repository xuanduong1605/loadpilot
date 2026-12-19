package dev.loadpilot.experiments;

import dev.loadpilot.integrations.ConnectionProblem;
import dev.loadpilot.integrations.k6.RuntimeVerifierStore;
import java.util.Map;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

/**
 * Worker/Controller API v1 for Automatic Signed Runtime Verification.
 * Authenticated exclusively via stateless worker-specific bearer token (ROLE_VERIFIER_WORKER).
 */
@RestController
@RequestMapping("/api/workers/runtime-verification/v1")
public class WorkerRuntimeVerificationApi {
    private final RuntimeVerificationService service;

    public WorkerRuntimeVerificationApi(RuntimeVerificationService service) {
        this.service = service;
    }

    @PostMapping("/claim")
    public ResponseEntity<?> claim(
            @RequestBody(required = false) RuntimeVerificationService.ClaimRequest request,
            Authentication auth) {
        var worker = requireWorker(auth);
        var claimed = service.claim(worker, request);
        if (claimed.isEmpty()) {
            return ResponseEntity.noContent().build();
        }
        return ResponseEntity.ok(claimed.get());
    }

    @PutMapping("/leases/{requestId}/result")
    public ResponseEntity<?> submitResult(
            @PathVariable UUID requestId,
            @RequestBody(required = false) RuntimeVerificationService.ResultSubmission submission,
            Authentication auth) {
        var worker = requireWorker(auth);
        var outcome = service.submitResult(worker, requestId, submission);
        if (outcome.httpStatus() == 204) {
            return ResponseEntity.noContent().build();
        }
        return ResponseEntity.status(outcome.httpStatus()).body(Map.of(
                "code", outcome.code(),
                "message", outcome.message()));
    }

    @ExceptionHandler(ConnectionProblem.class)
    public ResponseEntity<Map<String, Object>> handleProblem(ConnectionProblem problem) {
        return ResponseEntity.status(problem.status()).body(Map.of(
                "code", problem.code(),
                "message", problem.getMessage()));
    }

    private static RuntimeVerifierStore.WorkerView requireWorker(Authentication auth) {
        if (auth == null || !(auth.getPrincipal() instanceof RuntimeVerifierStore.WorkerView worker)) {
            throw new ConnectionProblem(401, "UNAUTHENTICATED", "Worker authentication required.");
        }
        return worker;
    }
}
