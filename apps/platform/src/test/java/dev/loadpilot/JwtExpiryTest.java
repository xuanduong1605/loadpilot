package dev.loadpilot;

import dev.loadpilot.integrations.JwtExpiry;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Base64;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;

class JwtExpiryTest {
    @Test
    void extractsExpiryFromJwtPayloadAndIgnoresOpaqueTokens() {
        long exp = Instant.parse("2026-12-20T12:00:00Z").getEpochSecond();
        String header = Base64.getUrlEncoder().withoutPadding().encodeToString("{\"alg\":\"RS256\"}".getBytes(StandardCharsets.UTF_8));
        String payload = Base64.getUrlEncoder().withoutPadding().encodeToString(("{\"sub\":\"system:serviceaccount:ns:runner\",\"exp\":" + exp + "}").getBytes(StandardCharsets.UTF_8));
        String jwt = header + "." + payload + ".sig";

        assertThat(JwtExpiry.extractExpiry(jwt)).isEqualTo(Instant.ofEpochSecond(exp));
        assertThat(JwtExpiry.extractExpiry("opaque-token-without-dots")).isNull();
        assertThat(JwtExpiry.extractExpiry("bad.!!!.sig")).isNull();
        assertThat(JwtExpiry.extractExpiry(null)).isNull();
    }
}
