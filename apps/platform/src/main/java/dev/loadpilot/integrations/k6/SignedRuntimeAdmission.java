package dev.loadpilot.integrations.k6;

import java.security.MessageDigest;
import java.security.PublicKey;
import java.time.*;
import java.util.HexFormat;
import java.util.Objects;
import java.util.function.Supplier;

/** Signature authenticates probe results; current readback prevents replay after node/CNI/policy drift. */
public final class SignedRuntimeAdmission implements RuntimeAdmission {
    public record TrustLoad(SignedRuntimeEvidence evidence, String errorCode, String errorMessage) {
        public static TrustLoad ok(SignedRuntimeEvidence evidence) { return new TrustLoad(evidence, null, null); }
        public static TrustLoad failed(String code, String message) { return new TrustLoad(null, code, message); }
    }
    private final Supplier<TrustLoad> source;
    private final KubernetesRuntimeState state;
    private final Clock clock;
    public SignedRuntimeAdmission(SignedRuntimeEvidence evidence,KubernetesRuntimeState state,Clock clock){
        this(() -> TrustLoad.ok(evidence), state, clock, true);
    }
    SignedRuntimeAdmission(Supplier<SignedRuntimeEvidence> source, KubernetesRuntimeState state, Clock clock) {
        this(() -> {
            var ev = source.get();
            return ev == null ? TrustLoad.failed("UNCONFIGURED", "Runtime admission is not configured.") : TrustLoad.ok(ev);
        }, state, clock, true);
    }
    public SignedRuntimeAdmission(Supplier<TrustLoad> source, KubernetesRuntimeState state, Clock clock, boolean typed) {
        this.source = source;
        this.state = state;
        this.clock = clock;
    }
    private TrustLoad currentTrust() {
        var loaded = source.get();
        return loaded == null ? TrustLoad.failed("UNCONFIGURED", "Runtime admission is not configured.") : loaded;
    }
    public boolean available() {
        var trust = currentTrust();
        return trust.evidence() != null && trust.evidence().configured() && state != null;
    }
    @Override public String unavailabilityReason() {
        var trust = currentTrust();
        return trust.errorMessage();
    }
    @Override public boolean checksProfileOnReadiness(){return true;}
    @Override public Preflight preflight(K6PlanEnvelope.Prepared plan){
        var trust = currentTrust();
        var evidence = trust.evidence();
        if(evidence == null || !evidence.configured() || state == null) {
            String code = trust.errorCode() != null ? trust.errorCode() : "UNCONFIGURED";
            String msg = trust.errorMessage() != null ? trust.errorMessage() : "Runtime admission is not configured.";
            return new Preflight(false, msg, null, null, null, code, null);
        }
        var pre = evidence.preflight(plan,clock.instant());
        if (!pre.ready()) return pre;
        try {
            var verified = evidence.load(plan, clock.instant());
            var report = verified.report();
            String current = state.read(plan, report.nodes());
            if (current == null) {
                return new Preflight(false,
                        "Could not verify current cluster runtime state against the signed probe receipt. Check the worker connection and try again.",
                        pre.profileSha256(), pre.validUntil(), pre.verifiedNodes(), "RUNTIME_UNAVAILABLE", pre.runBudgetDeadline());
            }
            if (!current.equals(report.stateSha256())) {
                return new Preflight(false,
                        "Cluster runtime state changed since the signed probe receipt was issued. Wait for active probes to finish or publish fresh signed probes.",
                        pre.profileSha256(), pre.validUntil(), pre.verifiedNodes(), "RUNTIME_STATE_CHANGED", pre.runBudgetDeadline());
            }
            return pre;
        } catch (RuntimeAdmission.Rejection rejection) {
            return new Preflight(false, preflightMessage(rejection.code()),
                    pre.profileSha256(), pre.validUntil(), pre.verifiedNodes(), rejection.code(), pre.runBudgetDeadline());
        } catch (RuntimeException unavailable) {
            return new Preflight(false,
                    "Could not verify current cluster runtime state against the signed probe receipt. Check the worker connection and try again.",
                    pre.profileSha256(), pre.validUntil(), pre.verifiedNodes(), "RUNTIME_UNAVAILABLE", pre.runBudgetDeadline());
        }
    }
    private static String preflightMessage(String code) {
        return switch (code) {
            case "ACTIVE_EGRESS_POLICY" -> "Another probe or unexpected egress NetworkPolicy is active in the worker namespace. Wait for active probes to finish and clean up, then check readiness again.";
            case "RUNTIME_STATE_CHANGED" -> "Cluster runtime state changed since the signed probe receipt was issued. Wait for active probes to finish or publish fresh signed probes.";
            case "RUNTIME_UNAVAILABLE" -> "Could not read current cluster runtime state for admission verification. Check the worker connection and try again.";
            default -> "Runtime probe evidence is unavailable or no longer matches the execution plan.";
        };
    }
    public Grant verify(K6PlanEnvelope.Prepared plan){
        var trust = currentTrust();
        var evidence = trust.evidence();
        if(evidence == null || !evidence.configured() || state == null) {
            String code = trust.errorCode() != null ? trust.errorCode() : "UNCONFIGURED";
            String msg = trust.errorMessage() != null ? trust.errorMessage() : "Runtime admission is not configured.";
            throw new RuntimeAdmission.Rejection(code, msg);
        }
        var verified=evidence.load(plan,clock.instant());var report=verified.report();
        String first=state.read(plan,report.nodes()),last=state.read(plan,report.nodes());
        if(first==null || last==null)throw new RuntimeAdmission.Rejection("RUNTIME_UNAVAILABLE","Kubernetes runtime state could not be read for admission verification.");
        if(!first.equals(last))throw new RuntimeAdmission.Rejection("RUNTIME_STATE_CHANGED","Cluster runtime state changed during admission verification.");
        if(!first.equals(report.stateSha256()))throw new RuntimeAdmission.Rejection("RUNTIME_STATE_CHANGED","Cluster runtime state drifted from the signed probe receipt.");
        if(!report.validUntil().isAfter(clock.instant()))throw new RuntimeAdmission.Rejection("EXPIRED","Signed runtime probe receipt expired.");
        return new Grant(report.verificationId(),plan.sha256(),report.validUntil(),verified.sha256());
    }
    public void recheck(K6PlanEnvelope.Prepared plan,Grant grant){
        if(grant==null || !Objects.equals(grant.planSha256(),plan.sha256()) || !grant.equals(verify(plan)))
            throw new RuntimeAdmission.Rejection("RUNTIME_STATE_CHANGED","Runtime admission evidence changed during worker startup.");
    }
    @Override
    public PublishedReceipt verifyAndPublish(K6PlanEnvelope.Prepared plan, byte[] envelopeBytes, String expectedKeyId, PublicKey expectedKey) {
        var trust = currentTrust();
        var evidence = trust.evidence();
        if (evidence == null || !evidence.configured() || evidence.directory() == null || state == null) {
            String code = trust.errorCode() != null ? trust.errorCode() : "UNCONFIGURED";
            String msg = trust.errorMessage() != null ? trust.errorMessage() : "Runtime admission is not configured.";
            throw new RuntimeAdmission.Rejection(code, msg);
        }
        Instant now = clock.instant();
        var verified = evidence.verifyEnvelopeWithKey(plan, envelopeBytes, expectedKeyId, expectedKey, now);
        var report = verified.report();
        String first = state.read(plan, report.nodes());
        String last = state.read(plan, report.nodes());
        if (first == null || last == null) {
            throw new RuntimeAdmission.Rejection("RUNTIME_UNAVAILABLE", "Kubernetes runtime state could not be read for receipt publication.");
        }
        if (!first.equals(last)) {
            throw new RuntimeAdmission.Rejection("RUNTIME_STATE_CHANGED", "Cluster runtime state changed during receipt publication.");
        }
        if (!first.equals(report.stateSha256())) {
            throw new RuntimeAdmission.Rejection("RUNTIME_STATE_CHANGED", "Cluster runtime state drifted from the uploaded probe receipt.");
        }
        if (!report.validUntil().isAfter(now)) {
            throw new RuntimeAdmission.Rejection("EXPIRED", "Uploaded runtime probe receipt is already expired.");
        }
        boolean installed = evidence.publishVerifiedEnvelope(report.profileSha256(), envelopeBytes, report.validUntil());
        String envelopeSha;
        try {
            envelopeSha = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(envelopeBytes));
        } catch (Exception impossible) {
            throw new IllegalStateException(impossible);
        }
        return new PublishedReceipt(report.verificationId(), report.profileSha256(), envelopeSha, report.validUntil(), report.nodes().size(), installed);
    }
}
