package dev.loadpilot.loadtesting;

import dev.loadpilot.experiments.ExperimentDrafts;
import jakarta.validation.Valid;
import java.net.URI;
import java.security.Principal;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/experiments/adaptive")
public class AdaptiveApi {
    private final AdaptiveSessionStore store;
    private final AdaptiveOrchestrator orchestrator;

    public AdaptiveApi(AdaptiveSessionStore store) {
        this(store, null);
    }

    @Autowired
    public AdaptiveApi(AdaptiveSessionStore store, AdaptiveOrchestrator orchestrator) {
        this.store = store;
        this.orchestrator = orchestrator;
    }

    @GetMapping("/readiness")
    public AdaptiveOrchestrator.Readiness readiness(@RequestParam UUID snapshotId) {
        if (orchestrator == null) {
            throw new ExperimentDrafts.Problem(503, "Adaptive orchestration is unavailable.");
        }
        return orchestrator.readiness(snapshotId);
    }

    @PostMapping
    public ResponseEntity<AdaptiveSessionStore.SessionView> create(
            @Valid @RequestBody AdaptiveSessionStore.CreateRequest request, Principal actor) {
        var method = request.method() == null ? AdaptiveModels.Method.ADAPTIVE : request.method();
        var view = orchestrator != null && Boolean.TRUE.equals(request.startExecution())
                ? orchestrator.start(request.snapshotId(), method, actor.getName())
                : store.create(request.snapshotId(), method, actor.getName());
        return ResponseEntity.created(URI.create("/api/experiments/adaptive/" + view.summary().id())).body(view);
    }

    @PostMapping("/{id}/advance")
    public AdaptiveSessionStore.SessionView advance(@PathVariable UUID id) {
        if (orchestrator == null) {
            throw new ExperimentDrafts.Problem(503, "Adaptive orchestration is unavailable.");
        }
        return orchestrator.advanceSession(id);
    }

    @GetMapping
    public List<AdaptiveSessionStore.SessionSummary> list(
            @RequestParam(required = false) UUID targetId,
            @RequestParam(defaultValue = "25") int limit) {
        return store.list(targetId, limit);
    }

    @GetMapping("/{id}")
    public AdaptiveSessionStore.SessionView get(@PathVariable UUID id) {
        return store.get(id);
    }

    @PostMapping("/{id}/stop")
    public AdaptiveSessionStore.SessionView stop(@PathVariable UUID id, Principal actor) {
        return orchestrator != null
                ? orchestrator.stop(id, actor.getName())
                : store.stop(id, actor.getName());
    }

    @RestControllerAdvice(basePackageClasses = AdaptiveApi.class)
    static class Errors {
        @ExceptionHandler(ExperimentDrafts.Problem.class)
        ResponseEntity<?> problem(ExperimentDrafts.Problem error) {
            String msg = error.getMessage() == null ? "Adaptive session request failed." : error.getMessage();
            String code = msg.startsWith("MODE_MISMATCH:") ? "MODE_MISMATCH" : "ADAPTIVE_ERROR";
            String clean = msg.startsWith("MODE_MISMATCH:") ? msg.substring("MODE_MISMATCH:".length()).trim() : msg;
            return ResponseEntity.status(error.status()).body(Map.of("code", code, "message", clean));
        }
    }
}
