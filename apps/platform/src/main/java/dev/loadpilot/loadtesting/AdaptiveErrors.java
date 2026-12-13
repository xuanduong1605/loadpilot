package dev.loadpilot.loadtesting;

import dev.loadpilot.experiments.ExperimentDrafts;
import java.util.Map;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;

@RestControllerAdvice(basePackageClasses = AdaptiveApi.class)
public class AdaptiveErrors {
    @ExceptionHandler(ExperimentDrafts.Problem.class)
    ResponseEntity<?> problem(ExperimentDrafts.Problem error) {
        return ResponseEntity.status(error.status()).body(Map.of("code", "ADAPTIVE_ERROR", "message", error.getMessage()));
    }

    @ExceptionHandler({IllegalArgumentException.class, MethodArgumentNotValidException.class,
            HttpMessageNotReadableException.class, MethodArgumentTypeMismatchException.class})
    ResponseEntity<?> invalid(Exception error) {
        return ResponseEntity.badRequest().body(Map.of("code", "ADAPTIVE_INVALID", "message", "Provide valid adaptive session parameters."));
    }
}
