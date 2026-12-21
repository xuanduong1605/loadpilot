package dev.loadpilot.integrations;

import jakarta.validation.constraints.*;
import java.time.Instant;
import java.time.format.DateTimeParseException;

public record ConnectionInput(@Min(0) long revision, @Min(1) long targetRevision,
        @NotBlank @Size(max=2048) String kubernetesUrl, @NotNull @Size(max=16384) String kubernetesCa,
        @NotNull @Size(max=8192) @Pattern(regexp="[A-Za-z0-9._~+/=\\-]*") String kubernetesToken,
        @NotNull @Size(max=2048) String prometheusUrl, @NotNull @Size(max=16384) String prometheusCa,
        @NotNull @Size(max=8192) @Pattern(regexp="[A-Za-z0-9._~+/=\\-]*") String prometheusToken,
        @AssertTrue boolean readOnlyAcknowledged,
        @Pattern(regexp="^(?:|INDEPENDENT|SHARED_KUBERNETES)$") String prometheusAuthMode,
        Boolean verifyAndEnroll,
        @Size(max=253) String expectedServiceAccount,
        @Size(max=128) String expectedServiceAccountUid,
        @Size(max=64) String tokenExpiresAt) {
    public ConnectionInput(long revision, long targetRevision, String kubernetesUrl, String kubernetesCa,
                           String kubernetesToken, String prometheusUrl, String prometheusCa,
                           String prometheusToken, boolean readOnlyAcknowledged) {
        this(revision, targetRevision, kubernetesUrl, kubernetesCa, kubernetesToken,
                prometheusUrl, prometheusCa, prometheusToken, readOnlyAcknowledged, "INDEPENDENT", Boolean.FALSE,
                null, null, null);
    }
    public ConnectionInput(long revision, long targetRevision, String kubernetesUrl, String kubernetesCa,
                           String kubernetesToken, String prometheusUrl, String prometheusCa,
                           String prometheusToken, boolean readOnlyAcknowledged, String prometheusAuthMode,
                           Boolean verifyAndEnroll) {
        this(revision, targetRevision, kubernetesUrl, kubernetesCa, kubernetesToken,
                prometheusUrl, prometheusCa, prometheusToken, readOnlyAcknowledged, prometheusAuthMode, verifyAndEnroll,
                null, null, null);
    }
    public String normalizedPrometheusAuthMode() {
        return "SHARED_KUBERNETES".equals(prometheusAuthMode) ? "SHARED_KUBERNETES" : "INDEPENDENT";
    }
    public boolean hasExpectedIdentity() {
        return (expectedServiceAccount != null && !expectedServiceAccount.isBlank())
                || (expectedServiceAccountUid != null && !expectedServiceAccountUid.isBlank());
    }
    public boolean shouldVerifyAndEnroll() {
        return Boolean.TRUE.equals(verifyAndEnroll) || hasExpectedIdentity();
    }
    public Instant parsedTokenExpiresAt() {
        if (tokenExpiresAt == null || tokenExpiresAt.isBlank()) return null;
        try {
            return Instant.parse(tokenExpiresAt.trim());
        } catch (DateTimeParseException invalid) {
            throw ConnectionProblem.invalid();
        }
    }
    @Override public String toString() { return "ConnectionInput[credentials=redacted]"; }
}
