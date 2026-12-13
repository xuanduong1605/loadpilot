package dev.loadpilot.measurements;

import dev.loadpilot.experiments.ExperimentDrafts;
import java.util.Map;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;

@RestControllerAdvice(basePackageClasses = MeasurementApi.class)
public class MeasurementErrors {
    @ExceptionHandler(ExperimentDrafts.Problem.class)
    ResponseEntity<?> problem(ExperimentDrafts.Problem error) {
        return ResponseEntity.status(error.status()).body(Map.of("code", "MEASUREMENT_ERROR", "message", error.getMessage()));
    }

    @ExceptionHandler({IllegalArgumentException.class, MethodArgumentTypeMismatchException.class})
    ResponseEntity<?> invalid(Exception error) {
        return ResponseEntity.badRequest().body(Map.of("code", "MEASUREMENT_INVALID", "message", "Provide a valid run identifier and measurement parameters."));
    }
}
