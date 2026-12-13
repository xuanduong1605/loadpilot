package dev.loadpilot.measurements;

import java.security.Principal;
import java.util.UUID;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/experiments/runs")
public class MeasurementApi {
    private final MeasurementService measurements;

    public MeasurementApi(MeasurementService measurements) {
        this.measurements = measurements;
    }

    @GetMapping("/{id}/verdict")
    public MeasurementService.VerdictView verdict(@PathVariable UUID id) {
        return measurements.read(id);
    }

    @PostMapping("/{id}/verdict/evaluate")
    public MeasurementService.VerdictView evaluate(@PathVariable UUID id, Principal actor) {
        measurements.evaluateFromSavedRun(id, actor == null ? "operator" : actor.getName());
        return measurements.read(id);
    }
}
