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
        String message = error.getMessage() == null ? "Adaptive session request failed." : error.getMessage();
        boolean mismatch = message.startsWith("MODE_MISMATCH:");
        return ResponseEntity.status(error.status()).body(Map.of("code", mismatch ? "MODE_MISMATCH" : "ADAPTIVE_ERROR",
                "message", mismatch ? message.substring("MODE_MISMATCH:".length()).trim() : message));
    }

    @ExceptionHandler({IllegalArgumentException.class, MethodArgumentNotValidException.class,
            HttpMessageNotReadableException.class, MethodArgumentTypeMismatchException.class})
    ResponseEntity<?> invalid(Exception error) {
        return ResponseEntity.badRequest().body(Map.of("code", "ADAPTIVE_INVALID", "message", "Provide valid adaptive session parameters."));
    }
}
