package dev.loadpilot.integrations.k6;

import java.time.Instant;
import java.util.UUID;

/** Runtime verifier boundary. A policy declaration or API create acknowledgement is not admission evidence. */
public interface RuntimeAdmission {
    record Grant(UUID verificationId,String planSha256,Instant validUntil,String evidenceSha256) {}
    record Preflight(boolean ready,String reason,String profileSha256,Instant validUntil,Integer verifiedNodes) {}
    boolean available();
    Grant verify(K6PlanEnvelope.Prepared plan);
    void recheck(K6PlanEnvelope.Prepared plan,Grant grant);
    default boolean checksProfileOnReadiness() { return false; }
    default Preflight preflight(K6PlanEnvelope.Prepared plan) {
        return new Preflight(available(), available() ? "Runtime admission is configured." : "Runtime admission is not configured.", null, null, null);
    }
}
