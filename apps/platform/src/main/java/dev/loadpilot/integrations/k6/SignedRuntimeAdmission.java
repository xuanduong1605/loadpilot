package dev.loadpilot.integrations.k6;

import java.time.*;
import java.util.Objects;
import java.util.function.Supplier;

/** Signature authenticates probe results; current readback prevents replay after node/CNI/policy drift. */
public final class SignedRuntimeAdmission implements RuntimeAdmission {
    private final Supplier<SignedRuntimeEvidence> source;
    private final KubernetesRuntimeState state;
    private final Clock clock;
    public SignedRuntimeAdmission(SignedRuntimeEvidence evidence,KubernetesRuntimeState state,Clock clock){
        this(() -> evidence, state, clock);
    }
    SignedRuntimeAdmission(Supplier<SignedRuntimeEvidence> source, KubernetesRuntimeState state, Clock clock) {
        this.source = source;
        this.state = state;
        this.clock = clock;
    }
    public boolean available() {
        var evidence = source.get();
        return evidence != null && evidence.configured() && state != null;
    }
    @Override public boolean checksProfileOnReadiness(){return true;}
    @Override public Preflight preflight(K6PlanEnvelope.Prepared plan){
        var evidence = source.get();
        if(evidence == null || !evidence.configured() || state == null)
            return new Preflight(false,"Runtime admission is not configured.",null,null,null,"UNCONFIGURED",null);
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
        var evidence = source.get();
        if(evidence == null || !evidence.configured() || state == null)
            throw new RuntimeAdmission.Rejection("UNCONFIGURED","Runtime admission is not configured.");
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
}
