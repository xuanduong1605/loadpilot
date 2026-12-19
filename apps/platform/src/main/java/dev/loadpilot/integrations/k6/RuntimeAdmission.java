package dev.loadpilot.integrations.k6;

import java.security.PublicKey;
import java.time.Instant;
import java.util.UUID;

/** Runtime verifier boundary. A policy declaration or API create acknowledgement is not admission evidence. */
public interface RuntimeAdmission {
    /** Fail-closed admission failure carrying a fixed allowlisted diagnostic code (never upstream bodies or secrets). */
    final class Rejection extends IllegalStateException {
        private final String code;
        public Rejection(String code, String message) {
            super(message);
            this.code = code;
        }
        public String code() { return code; }
    }
    record Grant(UUID verificationId,String planSha256,Instant validUntil,String evidenceSha256) {}
    record PublishedReceipt(UUID verificationId,String profileSha256,String envelopeSha256,Instant validUntil,int verifiedNodes,boolean installed) {}
    record Preflight(boolean ready,String reason,String profileSha256,Instant validUntil,Integer verifiedNodes,String failureKind,Instant runBudgetDeadline) {
        public Preflight(boolean ready,String reason,String profileSha256,Instant validUntil,Integer verifiedNodes) {
            this(ready,reason,profileSha256,validUntil,verifiedNodes,ready?null:"POLICY_MISMATCH",null);
        }
        public Preflight(boolean ready,String reason,String profileSha256,Instant validUntil,Integer verifiedNodes,String failureKind) {
            this(ready,reason,profileSha256,validUntil,verifiedNodes,failureKind,null);
        }
    }
    boolean available();
    default String unavailabilityReason() { return null; }
    Grant verify(K6PlanEnvelope.Prepared plan);
    void recheck(K6PlanEnvelope.Prepared plan,Grant grant);
    default boolean checksProfileOnReadiness() { return false; }
    default Preflight preflight(K6PlanEnvelope.Prepared plan) {
        return new Preflight(available(), available() ? "Runtime admission is configured." : "Runtime admission is not configured.", null, null, null);
    }
    /** Validates and atomically publishes an enrolled worker's signed receipt envelope. */
    default PublishedReceipt verifyAndPublish(K6PlanEnvelope.Prepared plan, byte[] envelopeBytes, String expectedKeyId, PublicKey expectedKey) {
        throw new Rejection("UNCONFIGURED", "Signed runtime receipt publication is not configured.");
    }
}
