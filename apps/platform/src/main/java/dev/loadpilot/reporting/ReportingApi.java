package dev.loadpilot.reporting;

import dev.loadpilot.experiments.ExperimentDrafts;
import java.net.URI;
import java.security.Principal;
import java.util.*;
import org.springframework.http.*;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;

@RestController
@RequestMapping("/api/reports")
public class ReportingApi {
    private final ReportService reports;
    private final EvaluationExport evaluation;

    public ReportingApi(ReportService reports, EvaluationExport evaluation) {
        this.reports = reports;
        this.evaluation = evaluation;
    }

    @PostMapping("/runs/{runId}")
    public ResponseEntity<ReportService.SavedReport> create(@PathVariable UUID runId, Principal actor) {
        var saved = reports.createSnapshot(runId, actor.getName());
        return ResponseEntity.created(URI.create("/api/reports/" + saved.id())).body(saved);
    }

    @GetMapping
    public List<ReportService.ReportSummary> list(
            @RequestParam(required = false) UUID runId,
            @RequestParam(defaultValue = "25") int limit) {
        return reports.list(runId, limit);
    }

    @GetMapping("/{id}")
    public ReportService.SavedReport get(@PathVariable UUID id) {
        return reports.get(id);
    }

    @GetMapping("/{id}/export")
    public ResponseEntity<String> export(@PathVariable UUID id, @RequestParam(defaultValue = "json") String format) {
        String normalized = format.toLowerCase(Locale.ROOT);
        String body = reports.export(id, normalized);
        MediaType type = switch (normalized) {
            case "html" -> MediaType.TEXT_HTML;
            case "csv" -> MediaType.parseMediaType("text/csv;charset=UTF-8");
            default -> MediaType.APPLICATION_JSON;
        };
        return ResponseEntity.ok()
                .contentType(type)
                .header(HttpHeaders.CONTENT_DISPOSITION, "attachment; filename=\"loadpilot-report-" + id + "." + normalized + "\"")
                .header("X-Content-Type-Options", "nosniff")
                .body(body);
    }

    /** All capacity sessions and their trials, optionally for one service: JSON with both tables, or one table as CSV. */
    @GetMapping("/evaluation")
    public ResponseEntity<?> evaluation(@RequestParam(required = false) UUID targetId,
                                        @RequestParam(required = false) EvaluationExport.Table table) {
        String name = "loadpilot-evaluation" + (table == null ? ".json" : "-" + table.name().toLowerCase(Locale.ROOT) + ".csv");
        return ResponseEntity.ok()
                .contentType(table == null ? MediaType.APPLICATION_JSON : MediaType.parseMediaType("text/csv;charset=UTF-8"))
                .header(HttpHeaders.CONTENT_DISPOSITION, "attachment; filename=\"" + name + "\"")
                .header("X-Content-Type-Options", "nosniff")
                .body(table == null ? evaluation.read(targetId) : evaluation.csv(targetId, table));
    }

    @GetMapping("/compatibility")
    public ReportModels.CompatibilityReport compatibility(
            @RequestParam UUID baselineRunId,
            @RequestParam UUID candidateRunId) {
        return reports.compareCompatibility(baselineRunId, candidateRunId);
    }

    @PostMapping("/retention/dry-run")
    public ReportModels.RetentionResult retentionDryRun(
            @RequestParam(defaultValue = "30") int olderThanDays, Principal actor) {
        return reports.evaluateRetention(olderThanDays, true, actor.getName());
    }

    @RestControllerAdvice(basePackageClasses = ReportingApi.class)
    static class Errors {
        @ExceptionHandler(ExperimentDrafts.Problem.class)
        ResponseEntity<?> problem(ExperimentDrafts.Problem error) {
            return ResponseEntity.status(error.status()).body(Map.of("code", "REPORTING_ERROR", "message", error.getMessage()));
        }

        @ExceptionHandler({IllegalArgumentException.class, MethodArgumentTypeMismatchException.class})
        ResponseEntity<?> invalid(Exception error) {
            return ResponseEntity.badRequest().body(Map.of("code", "REPORTING_INVALID", "message", "Provide valid reporting parameters."));
        }
    }
}
