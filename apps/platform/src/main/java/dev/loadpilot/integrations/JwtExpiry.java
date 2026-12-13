package dev.loadpilot.integrations;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Base64;

/**
 * Best-effort, read-only JWT expiry extractor for Kubernetes projected ServiceAccount tokens.
 * Never logs, stores, or returns token material. Returns null for opaque or non-JWT tokens.
 */
public final class JwtExpiry {
    private static final ObjectMapper JSON = new ObjectMapper();

    private JwtExpiry() {}

    public static Instant extractExpiry(String token) {
        if (token == null || token.isBlank()) return null;
        String trimmed = token.trim();
        int firstDot = trimmed.indexOf('.');
        if (firstDot <= 0) return null;
        int secondDot = trimmed.indexOf('.', firstDot + 1);
        if (secondDot <= firstDot + 1 || trimmed.indexOf('.', secondDot + 1) >= 0) return null;
        String payloadPart = trimmed.substring(firstDot + 1, secondDot);
        if (payloadPart.length() > 16384) return null;
        try {
            byte[] decoded = Base64.getUrlDecoder().decode(payloadPart);
            var node = JSON.readTree(new String(decoded, StandardCharsets.UTF_8));
            var exp = node.get("exp");
            if (exp == null || !exp.isIntegralNumber()) return null;
            long epochSeconds = exp.asLong();
            if (epochSeconds <= 0 || epochSeconds > 4_102_444_800L) return null;
            return Instant.ofEpochSecond(epochSeconds);
        } catch (Exception ignored) {
            return null;
        }
    }
}
