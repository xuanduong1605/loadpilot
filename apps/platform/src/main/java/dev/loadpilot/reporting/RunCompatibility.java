package dev.loadpilot.reporting;

import dev.loadpilot.experiments.ExperimentSnapshots;
import dev.loadpilot.reporting.ReportModels.CompatibilityReport;
import java.util.*;

/** Pure deterministic compatibility checker for comparing two experiment runs honestly. */
public final class RunCompatibility {
    private RunCompatibility() {}

    public static CompatibilityReport check(UUID baselineRunId, ExperimentSnapshots.Inputs a,
                                            UUID candidateRunId, ExperimentSnapshots.Inputs b) {
        List<String> matched = new ArrayList<>();
        List<String> mismatches = new ArrayList<>();

        if (Objects.equals(a.scenario().script().sha256(), b.scenario().script().sha256())) {
            matched.add("scenario_hash");
        } else {
            mismatches.add("Script content hash differs (" + shortHash(a.scenario().script().sha256())
                    + " vs " + shortHash(b.scenario().script().sha256()) + ").");
        }

        if (Objects.equals(a.mode(), b.mode())
                && Objects.equals(a.executor(), b.executor())
                && Objects.equals(a.loadUnit(), b.loadUnit())) {
            matched.add("load_model");
        } else {
            mismatches.add("Load mode/executor/unit differs (" + a.mode() + "/" + a.loadUnit()
                    + " vs " + b.mode() + "/" + b.loadUnit() + ").");
        }

        if (Objects.equals(a.measurementRate(), b.measurementRate())) {
            matched.add("requested_load");
        } else {
            mismatches.add("Requested measurement load differs (" + a.measurementRate() + " vs " + b.measurementRate() + ").");
        }

        if (Objects.equals(a.sloPolicy(), b.sloPolicy())) {
            matched.add("slo_policy");
        } else {
            mismatches.add("SLO policy thresholds or conditions differ.");
        }

        if (a.settings().warmupSeconds().equals(b.settings().warmupSeconds())
                && a.measurementSeconds() == b.measurementSeconds()) {
            matched.add("measurement_window");
        } else {
            mismatches.add("Warm-up or measurement window differs (" + a.settings().warmupSeconds() + "s/" + a.measurementSeconds()
                    + "s vs " + b.settings().warmupSeconds() + "s/" + b.measurementSeconds() + "s).");
        }

        if (Objects.equals(a.target().environment(), b.target().environment())
                && Objects.equals(a.target().namespace(), b.target().namespace())
                && Objects.equals(a.target().deployment(), b.target().deployment())
                && Objects.equals(a.target().container(), b.target().container())) {
            matched.add("target_environment");
        } else {
            mismatches.add("Target environment or workload scope differs (" + a.target().environment() + "/" + a.target().namespace()
                    + "/" + a.target().deployment() + " vs " + b.target().environment() + "/" + b.target().namespace()
                    + "/" + b.target().deployment() + ").");
        }

        boolean compatible = mismatches.isEmpty();
        String summary = compatible
                ? "Runs are directly comparable across all 6 dimensions (script hash, load model, requested load, SLO policy, window, and environment)."
                : "Runs are NOT directly comparable (" + mismatches.size() + " mismatch" + (mismatches.size() == 1 ? "" : "es") + "): "
                  + String.join(" ", mismatches);
        return new CompatibilityReport(baselineRunId, candidateRunId, compatible,
                List.copyOf(matched), List.copyOf(mismatches), summary);
    }

    private static String shortHash(String hash) {
        return hash == null ? "none" : hash.substring(0, Math.min(8, hash.length()));
    }
}
