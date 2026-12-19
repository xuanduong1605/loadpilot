package dev.loadpilot.experiments;

import dev.loadpilot.integrations.ConnectionProblem;
import java.util.Map;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

/**
 * Operator API for checking and requesting automatic signed runtime verification
 * on a finalized single-run snapshot. Never exposes worker tokens or signing keys.
 */
@RestController
@RequestMapping("/api/experiments/snapshots")
public class SnapshotRuntimeVerificationApi {
    public record TriggerRequest(Boolean auto, Boolean force) {}

    private final RuntimeVerificationService service;

    public SnapshotRuntimeVerificationApi(RuntimeVerificationService service) {
        this.service = service;
    }

    @GetMapping("/{id}/runtime-verification")
    public RuntimeVerificationService.SnapshotStatus status(@PathVariable UUID id) {
        return service.snapshotStatus(id);
    }

    @PostMapping("/{id}/runtime-verification")
    public RuntimeVerificationService.SnapshotStatus request(
            @PathVariable UUID id,
            @RequestBody(required = false) TriggerRequest body,
            Authentication auth) {
        boolean auto = body != null && Boolean.TRUE.equals(body.auto());
        boolean force = body != null && Boolean.TRUE.equals(body.force());
        String actor = auth == null ? "operator" : auth.getName();
        return service.requestForSnapshot(id, auto ? "AUTO_REVIEW" : "OPERATOR", actor, force);
    }

    @ExceptionHandler(ConnectionProblem.class)
    public ResponseEntity<Map<String, Object>> handleProblem(ConnectionProblem problem) {
        return ResponseEntity.status(problem.status()).body(Map.of(
                "code", problem.code(),
                "message", problem.getMessage()));
    }
}
