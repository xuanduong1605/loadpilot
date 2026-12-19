package dev.loadpilot.optimization;

import dev.loadpilot.experiments.ExperimentDrafts;
import jakarta.validation.Valid;
import java.net.URI;
import java.security.Principal;
import java.util.*;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;

@RestController
@RequestMapping("/api/experiments/optimizations")
public class OptimizationApi {
    private final OptimizationService optimizations;

    public OptimizationApi(OptimizationService optimizations) {
        this.optimizations = optimizations;
    }

    @GetMapping("/readiness")
    public OptimizationService.Readiness readiness(@RequestParam UUID snapshotId) {
        return optimizations.readiness(snapshotId);
    }

    @PostMapping
    public ResponseEntity<OptimizationService.SessionView> start(
            @Valid @RequestBody OptimizationService.StartRequest request, Principal actor) {
        // Fails closed with 403/409 unless an explicit target-cluster mutation grant is configured and authorized.
        var view = optimizations.startAuthorized(request, (candidate, load) -> {
            throw new ExperimentDrafts.Problem(503, "Live candidate measurement runner is not bound for synchronous HTTP execution.");
        }, actor.getName());
        return ResponseEntity.created(URI.create("/api/experiments/optimizations/" + view.summary().id())).body(view);
    }

    @GetMapping
    public List<OptimizationService.SessionSummary> list(
            @RequestParam(required = false) UUID targetId,
            @RequestParam(defaultValue = "25") int limit) {
        return optimizations.list(targetId, limit);
    }

    @GetMapping("/{id}")
    public OptimizationService.SessionView get(@PathVariable UUID id) {
        return optimizations.get(id);
    }

    @PostMapping("/{id}/stop")
    public OptimizationService.SessionView stop(@PathVariable UUID id, Principal actor) {
        return optimizations.stop(id, actor.getName());
    }

    @RestControllerAdvice(basePackageClasses = OptimizationApi.class)
    static class Errors {
        @ExceptionHandler(ExperimentDrafts.Problem.class)
        ResponseEntity<?> problem(ExperimentDrafts.Problem error) {
            return ResponseEntity.status(error.status()).body(Map.of("code", "OPTIMIZATION_ERROR", "message", error.getMessage()));
        }

        @ExceptionHandler({IllegalArgumentException.class, MethodArgumentTypeMismatchException.class})
        ResponseEntity<?> invalid(Exception error) {
            return ResponseEntity.badRequest().body(Map.of("code", "OPTIMIZATION_INVALID", "message", error.getMessage() == null ? "Invalid optimization parameter." : error.getMessage()));
        }
    }
}
