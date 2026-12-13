package dev.loadpilot.workloads;

import dev.loadpilot.experiments.ExperimentDrafts;
import java.util.*;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;

@RestController
@RequestMapping("/api/workloads")
public class WorkloadApi {
    private final WorkloadControlService workloads;

    public WorkloadApi(WorkloadControlService workloads) {
        this.workloads = workloads;
    }

    @GetMapping("/sessions")
    public List<WorkloadControlService.SessionView> list(
            @RequestParam(required = false) UUID targetId,
            @RequestParam(defaultValue = "25") int limit) {
        return workloads.listSessions(targetId, limit);
    }

    @GetMapping("/sessions/{id}")
    public WorkloadControlService.SessionView get(@PathVariable UUID id) {
        return workloads.getSession(id);
    }

    @GetMapping("/targets/{targetId}/lease")
    public ResponseEntity<?> lease(@PathVariable UUID targetId) {
        var lease = workloads.getLease(targetId);
        return lease == null ? ResponseEntity.ok(Map.of("targetId", targetId, "status", "UNCLAIMED")) : ResponseEntity.ok(lease);
    }

    @RestControllerAdvice(basePackageClasses = WorkloadApi.class)
    static class Errors {
        @ExceptionHandler(ExperimentDrafts.Problem.class)
        ResponseEntity<?> problem(ExperimentDrafts.Problem error) {
            return ResponseEntity.status(error.status()).body(Map.of("code", "WORKLOAD_CONTROL_ERROR", "message", error.getMessage()));
        }

        @ExceptionHandler({IllegalArgumentException.class, MethodArgumentTypeMismatchException.class})
        ResponseEntity<?> invalid(Exception error) {
            return ResponseEntity.badRequest().body(Map.of("code", "WORKLOAD_INVALID", "message", error.getMessage() == null ? "Invalid workload parameter." : error.getMessage()));
        }
    }
}
