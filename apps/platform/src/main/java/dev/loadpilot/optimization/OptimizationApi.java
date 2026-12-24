package dev.loadpilot.optimization;

import dev.loadpilot.experiments.ExperimentDrafts;
import dev.loadpilot.integrations.ConnectionProblem;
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
    private final OptimizationRunner runner;

    public OptimizationApi(OptimizationService optimizations, OptimizationRunner runner) {
        this.optimizations = optimizations;
        this.runner = runner;
    }

    @GetMapping("/readiness")
    public OptimizationService.Readiness readiness(@RequestParam UUID snapshotId) {
        return optimizations.readiness(snapshotId);
    }

    @PostMapping
    public ResponseEntity<OptimizationService.SessionView> start(
            @Valid @RequestBody OptimizationService.StartRequest request, Principal actor) {
        var view = optimizations.start(request, actor.getName());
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

    /** Tries again to put the original settings back when that needed a person. */
    @PostMapping("/{id}/restore")
    public OptimizationService.SessionView restore(@PathVariable UUID id, Principal actor) {
        return runner.retryRestore(id, actor.getName());
    }

    @RestControllerAdvice(basePackageClasses = OptimizationApi.class)
    static class Errors {
        @ExceptionHandler(ExperimentDrafts.Problem.class)
        ResponseEntity<?> problem(ExperimentDrafts.Problem error) {
            return ResponseEntity.status(error.status()).body(Map.of("code", "OPTIMIZATION_ERROR", "message", error.getMessage()));
        }

        @ExceptionHandler(ConnectionProblem.class)
        ResponseEntity<?> access(ConnectionProblem error) {
            return ResponseEntity.status(error.status()).body(Map.of("code", error.code(), "message", error.getMessage()));
        }

        @ExceptionHandler({IllegalArgumentException.class, MethodArgumentTypeMismatchException.class})
        ResponseEntity<?> invalid(Exception error) {
            return ResponseEntity.badRequest().body(Map.of("code", "OPTIMIZATION_INVALID", "message", error.getMessage() == null ? "Invalid optimization parameter." : error.getMessage()));
        }
    }
}
