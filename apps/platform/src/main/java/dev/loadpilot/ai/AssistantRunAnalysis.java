package dev.loadpilot.ai;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import dev.loadpilot.ai.AssistantProvider.Issue;
import dev.loadpilot.experiments.ExperimentSnapshots.Inputs;
import dev.loadpilot.experiments.RunResults;
import dev.loadpilot.measurements.MeasurementService.SavedVerdict;
import dev.loadpilot.measurements.SloVerdict;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

@Service
class AssistantRunAnalysis {
    private static final Logger LOG = LoggerFactory.getLogger(AssistantRunAnalysis.class);
    private static final int MAX_FINDING_TEXT_LENGTH = 600;
    private static final Set<String> ALLOWED_ENTRY_FIELDS = Set.of("hypothesis", "suggestedCheck", "evidenceIds", "suggestedChange");
    private static final Pattern RESOURCE_TUNING_ACTION_FIRST = Pattern.compile(
            "(?iu)\\b(?:increas\\w*|decreas\\w*|scal\\w*|rais\\w*|lower\\w*|adjust\\w*|chang\\w*|tun\\w*|add\\w*|remov\\w*|reduc\\w*|bump\\w*|allocat\\w*|provis\\w*|resiz\\w*|upgr\\w*|modif\\w*|set(?:ting)?|more|fewer|extra|additional|higher)\\b[^.!?;\\n]{0,36}(?:\\b|\\d)(?:cpus?|vcpus?|replicas?|mcpu|millicores?)\\b");
    private static final Pattern RESOURCE_TUNING_TARGET_FIRST = Pattern.compile(
            "(?iu)\\b(?:cpus?|vcpus?|replicas?)\\b[^.!?;\\n]{0,28}\\b(?:scaling|tuning|chang(?:e|es|ing)|adjust(?:ment|ments|ing)|allocat(?:ion|ing)|provis(?:ion|ioning)|resiz(?:e|ing)|upgrad(?:e|es|ing)|bump(?:ing)?|increase|decrease|reduction)\\b");
    private static final Pattern RESOURCE_TUNING_UNITS = Pattern.compile(
            "(?iu)\\b(?:to|by|at\\s+least|recommend\\w*|suggest\\w*|propos\\w*|try|use|need\\w*|requir\\w*|target\\w*|allocat\\w*|provis\\w*|set(?:ting)?|bump\\w*|add\\w*|scal\\w*|increas\\w*|decreas\\w*|rais\\w*|lower\\w*)\\s+\\d+(?:\\.\\d+)?\\s*(?:mcpu|millicores?|vcpus?|cpus?|replicas?)\\b");
    enum Status { READY, INSUFFICIENT_DATA, PROVIDER_UNAVAILABLE }
    enum EvidenceId { WHOLE_RUN, PARTIAL_HTTP, COMPARISON_WHOLE_RUN, MEASUREMENT_WINDOW, COMPARISON_MEASUREMENT_WINDOW }
    enum EvidenceGapKind { CAPTURED, CAPTURE_OR_PERSISTENCE_FAILED, NOT_CONFIGURED }
    enum SuggestedChange {
        CAPTURE_POST_WARMUP_WINDOW, CHECK_MEASUREMENT_CAPTURE, ISOLATE_FAILING_REQUEST, REPEAT_MATCHED_RUN;

        boolean supportedBy(List<Observation> cited, boolean comparing, SloContext sloContext) {
            boolean hasMeasurement = cited.stream().anyMatch(o -> o.id() == EvidenceId.MEASUREMENT_WINDOW || o.id() == EvidenceId.COMPARISON_MEASUREMENT_WINDOW);
            return switch (this) {
                case CAPTURE_POST_WARMUP_WINDOW -> !cited.isEmpty() && !hasMeasurement
                        && (sloContext == null || sloContext.evidenceGapKind() == EvidenceGapKind.NOT_CONFIGURED);
                case CHECK_MEASUREMENT_CAPTURE -> !comparing && !cited.isEmpty() && !hasMeasurement
                        && sloContext != null && sloContext.evidenceGapKind() == EvidenceGapKind.CAPTURE_OR_PERSISTENCE_FAILED;
                case ISOLATE_FAILING_REQUEST -> cited.stream().anyMatch(observation -> observation.httpFailureRatio() > 0);
                case REPEAT_MATCHED_RUN -> comparing && cited.size() == 2;
            };
        }
    }

    record ResourceConditionSummary(String metric, String label, Double actualValue, Double thresholdValue,
                                    String operator, String unit, String status, String source, String reason) {}

    record SloContext(String latencyPercentile, int latencyThresholdMs, double maximumErrorRatio,
                      int plannedWarmupSeconds, int plannedMeasurementSeconds,
                      boolean measurementWindowCaptured, String coverageGapReason,
                      @JsonInclude(JsonInclude.Include.NON_NULL) EvidenceGapKind evidenceGapKind,
                      @JsonInclude(JsonInclude.Include.NON_NULL) Boolean verdictValid,
                      @JsonInclude(JsonInclude.Include.NON_EMPTY) List<ResourceConditionSummary> resourceConditions) {
        SloContext(String latencyPercentile, int latencyThresholdMs, double maximumErrorRatio,
                   int plannedWarmupSeconds, int plannedMeasurementSeconds,
                   boolean measurementWindowCaptured, String coverageGapReason) {
            this(latencyPercentile, latencyThresholdMs, maximumErrorRatio, plannedWarmupSeconds, plannedMeasurementSeconds,
                    measurementWindowCaptured, coverageGapReason,
                    measurementWindowCaptured ? EvidenceGapKind.CAPTURED : EvidenceGapKind.CAPTURE_OR_PERSISTENCE_FAILED, null, List.of());
        }
        SloContext(String latencyPercentile, int latencyThresholdMs, double maximumErrorRatio,
                   int plannedWarmupSeconds, int plannedMeasurementSeconds,
                   boolean measurementWindowCaptured, String coverageGapReason,
                   EvidenceGapKind evidenceGapKind, Boolean verdictValid) {
            this(latencyPercentile, latencyThresholdMs, maximumErrorRatio, plannedWarmupSeconds, plannedMeasurementSeconds,
                    measurementWindowCaptured, coverageGapReason, evidenceGapKind, verdictValid, List.of());
        }
    }
    record Observation(EvidenceId id, Instant from, Instant until, long httpRequests, double p95LatencyMs,
                       double httpFailureRatio, Double httpRequestsPerSecond,
                       @JsonInclude(JsonInclude.Include.NON_NULL) Double p90LatencyMs,
                       @JsonInclude(JsonInclude.Include.NON_NULL) Double p99LatencyMs,
                       @JsonInclude(JsonInclude.Include.NON_NULL) Double podSpanSeconds,
                       @JsonInclude(JsonInclude.Include.NON_NULL) Double k6DurationSeconds,
                       @JsonInclude(JsonInclude.Include.NON_NULL) String rateDenominator,
                       @JsonInclude(JsonInclude.Include.NON_NULL) Double achievedIterationsPerSecond,
                       @JsonInclude(JsonInclude.Include.NON_NULL) Boolean achievedLoadVerified,
                       @JsonInclude(JsonInclude.Include.NON_NULL) Double cpuUsageMillicores,
                       @JsonInclude(JsonInclude.Include.NON_NULL) Double memoryWorkingSetMiB,
                       @JsonInclude(JsonInclude.Include.NON_NULL) String resourceSource,
                       @JsonInclude(JsonInclude.Include.NON_NULL) Boolean resourceAvailable,
                       @JsonInclude(JsonInclude.Include.NON_NULL) Boolean resourceFresh) {
        Observation(EvidenceId id, Instant from, Instant until, long httpRequests, double p95LatencyMs,
                    double httpFailureRatio, Double httpRequestsPerSecond) {
            this(id, from, until, httpRequests, p95LatencyMs, httpFailureRatio, httpRequestsPerSecond,
                    null, null, null, null, null, null, null, null, null, null, null, null);
        }
        Observation(EvidenceId id, Instant from, Instant until, long httpRequests, double p95LatencyMs,
                    double httpFailureRatio, Double httpRequestsPerSecond, Double p90LatencyMs, Double p99LatencyMs) {
            this(id, from, until, httpRequests, p95LatencyMs, httpFailureRatio, httpRequestsPerSecond,
                    p90LatencyMs, p99LatencyMs, null, null, null, null, null, null, null, null, null, null);
        }
        Observation(EvidenceId id, Instant from, Instant until, long httpRequests, double p95LatencyMs,
                    double httpFailureRatio, Double httpRequestsPerSecond, Double p90LatencyMs, Double p99LatencyMs,
                    Double podSpanSeconds, Double k6DurationSeconds, String rateDenominator) {
            this(id, from, until, httpRequests, p95LatencyMs, httpFailureRatio, httpRequestsPerSecond,
                    p90LatencyMs, p99LatencyMs, podSpanSeconds, k6DurationSeconds, rateDenominator,
                    null, null, null, null, null, null, null);
        }
    }
    record Finding(String hypothesis, String suggestedCheck, List<EvidenceId> evidenceIds,
                   @JsonInclude(JsonInclude.Include.NON_NULL) SuggestedChange suggestedChange) {}
    record Comparison(UUID runId, String runStatus, String verdict, int requestedIterationsPerSecond, SloContext sloContext,
                      @JsonInclude(JsonInclude.Include.NON_NULL) Double baselineAchievedIterationsPerSecond,
                      @JsonInclude(JsonInclude.Include.NON_NULL) Double candidateAchievedIterationsPerSecond,
                      @JsonInclude(JsonInclude.Include.NON_NULL) Boolean achievedLoadVerified) {
        Comparison(UUID runId, String runStatus, String verdict, int requestedIterationsPerSecond, SloContext sloContext) {
            this(runId, runStatus, verdict, requestedIterationsPerSecond, sloContext, null, null, null);
        }
    }
    record Report(Status status, String runStatus, String verdict, List<Observation> observations, List<Finding> findings,
                  @JsonInclude(JsonInclude.Include.NON_NULL) Comparison comparison,
                  @JsonInclude(JsonInclude.Include.NON_NULL) Issue providerIssue,
                  @JsonInclude(JsonInclude.Include.NON_NULL) SloContext sloContext) {
        Report(Status status, String runStatus, String verdict, List<Observation> observations, List<Finding> findings,
               Comparison comparison, Issue providerIssue) {
            this(status, runStatus, verdict, observations, findings, comparison, providerIssue, null);
        }
    }

    private final ObjectMapper json;
    private final AssistantSuggestions suggestions;

    AssistantRunAnalysis(ObjectMapper json, AssistantSuggestions suggestions) {
        this.json = json;
        this.suggestions = suggestions;
    }

    Report analyze(String operator, RunResults.View view) {
        return analyze(operator, view, null, null);
    }

    Report analyze(String operator, RunResults.View view, Inputs inputs, SavedVerdict savedVerdict) {
        requireCollected(view);
        List<Observation> observations = observations(view, savedVerdict);
        SloContext sloContext = buildSloContext(inputs, savedVerdict);
        if (observations.isEmpty()) return report(Status.INSUFFICIENT_DATA, view, observations, List.of(), null, sloContext);
        return askProvider(operator, view, observations, null, sloContext);
    }

    Report compare(String operator, RunResults.View baseline, RunResults.View candidate, Inputs first, Inputs second) {
        return compare(operator, baseline, candidate, first, second, null, null);
    }

    Report compare(String operator, RunResults.View baseline, RunResults.View candidate, Inputs first, Inputs second,
                   SavedVerdict baselineVerdict,
                   SavedVerdict candidateVerdict) {
        requireCollected(baseline);
        requireCollected(candidate);
        if (!comparable(first, second)) throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_ENTITY,
                "Choose runs with the same registered system revision, script content, requested load, and measurement and execution settings.");
        var firstMeasure = measurementObservation(baselineVerdict, EvidenceId.MEASUREMENT_WINDOW);
        var secondMeasure = measurementObservation(candidateVerdict, EvidenceId.COMPARISON_MEASUREMENT_WINDOW);
        Double baseAchieved = firstMeasure.map(Observation::achievedIterationsPerSecond).orElse(null);
        Double candAchieved = secondMeasure.map(Observation::achievedIterationsPerSecond).orElse(null);
        boolean achievedVerified = firstMeasure.map(o -> Boolean.TRUE.equals(o.achievedLoadVerified())).orElse(false)
                && secondMeasure.map(o -> Boolean.TRUE.equals(o.achievedLoadVerified())).orElse(false);
        var comparison = new Comparison(candidate.runId(), candidate.status(), candidate.verdict(), first.measurementRate(),
                buildSloContext(second, candidateVerdict), baseAchieved, candAchieved, achievedVerified);
        var paired = new ArrayList<Observation>();
        boolean matchedMeasurement = firstMeasure.isPresent() && secondMeasure.isPresent();
        if (matchedMeasurement) {
            paired.add(firstMeasure.get());
            paired.add(secondMeasure.get());
        } else {
            wholeObservation(baseline, EvidenceId.WHOLE_RUN).ifPresent(paired::add);
            wholeObservation(candidate, EvidenceId.COMPARISON_WHOLE_RUN).ifPresent(paired::add);
        }
        var observations = List.copyOf(paired);
        SloContext sloContext = buildSloContext(first, baselineVerdict);
        if (observations.size() != 2 || !"COMPLETED".equals(baseline.status()) || !"COMPLETED".equals(candidate.status())) {
            return report(Status.INSUFFICIENT_DATA, baseline, observations, List.of(), comparison, sloContext);
        }
        return askProvider(operator, baseline, observations, comparison, sloContext);
    }

    private static void requireCollected(RunResults.View view) {
        if ("EVALUATING".equals(view.verdict()))
            throw new ResponseStatusException(HttpStatus.CONFLICT, "Measurement collection is in progress. Retry after evaluation.");
    }

    static boolean comparable(Inputs first, Inputs second) {
        return comparisonInput(first) && comparisonInput(second)
                && first.target().equals(second.target()) && first.scenario().script().sha256().equals(second.scenario().script().sha256())
                && first.measurementRate().equals(second.measurementRate()) && first.measurementSeconds() == second.measurementSeconds()
                && first.loadProfile().equals(second.loadProfile()) && first.executor().equals(second.executor())
                && first.executionBounds().equals(second.executionBounds()) && first.sloPolicy().equals(second.sloPolicy())
                && Objects.equals(first.settings().durationSeconds(), second.settings().durationSeconds())
                && Objects.equals(first.settings().warmupSeconds(), second.settings().warmupSeconds());
    }

    private static boolean comparisonInput(Inputs input) {
        return input != null && "experiment-input-v5".equals(input.schemaVersion()) && "SINGLE_RUN".equals(input.mode())
                && "iterations/s".equals(input.loadUnit()) && input.measurementRate() != null && input.measurementRate() > 0
                && input.target() != null && input.scenario() != null && input.scenario().script() != null
                && input.scenario().script().sha256() != null && input.settings() != null && input.executor() != null
                && input.loadProfile() != null && input.executionBounds() != null && input.sloPolicy() != null;
    }

    private Report askProvider(String operator, RunResults.View view, List<Observation> observations, Comparison comparison, SloContext sloContext) {
        var evidence = evidence(observations, comparison, sloContext, view.verdict());
        var reply = suggestions.analyzeRun(operator, evidence, schema(observations, comparison != null, sloContext));
        Issue issue = reply.issue();
        if (issue == null) {
            try {
                return report(Status.READY, view, observations, findings(reply.text(), observations, comparison != null, sloContext), comparison, sloContext);
            } catch (JsonProcessingException malformed) {
                LOG.warn("assistant_run_analysis_rejected request_id={} run_id={} comparing={} reason=malformed_json reply_length={}",
                        requestId(), view.runId(), comparison != null, reply.text() == null ? 0 : reply.text().length());
                issue = Issue.INVALID_RESPONSE;
            } catch (InvalidFindingException invalid) {
                LOG.warn("assistant_run_analysis_rejected request_id={} run_id={} comparing={} reason={} reply_length={}",
                        requestId(), view.runId(), comparison != null, invalid.reason(), reply.text() == null ? 0 : reply.text().length());
                issue = Issue.INVALID_RESPONSE;
            } catch (IllegalArgumentException invalid) {
                // Provider output is untrusted. Preserve the saved observations without its findings.
                LOG.warn("assistant_run_analysis_rejected request_id={} run_id={} comparing={} reason=invalid_argument reply_length={}",
                        requestId(), view.runId(), comparison != null, reply.text() == null ? 0 : reply.text().length());
                issue = Issue.INVALID_RESPONSE;
            }
        } else {
            LOG.warn("assistant_run_analysis_provider_issue request_id={} run_id={} comparing={} issue={}",
                    requestId(), view.runId(), comparison != null, issue.name());
        }
        return new Report(Status.PROVIDER_UNAVAILABLE, view.status(), view.verdict(), observations, List.of(), comparison, issue, sloContext);
    }

    ObjectNode followUp(Report report) {
        var context = evidence(report.observations(), report.comparison(), report.sloContext(), report.verdict());
        context.set("findings", json.valueToTree(report.findings()));
        return context;
    }

    private ObjectNode evidence(List<Observation> observations, Comparison comparison, SloContext sloContext, String verdict) {
        var evidence = json.createObjectNode().put("verdict", verdict);
        if (sloContext != null) evidence.set("configuredSlo", json.valueToTree(sloContext));
        if (comparison != null) {
            evidence.put("requestedIterationsPerSecond", comparison.requestedIterationsPerSecond());
            evidence.put("comparisonVerdict", comparison.verdict());
            evidence.set("comparisonSlo", json.valueToTree(comparison.sloContext()));
            if (observations.size() == 2) evidence.put("comparisonScope", observations.stream().anyMatch(o -> o.id() == EvidenceId.WHOLE_RUN)
                    ? "WHOLE_RUN_INCLUDING_WARMUP_NOT_SLO" : "MEASUREMENT_WINDOW");
        }
        var metrics = evidence.putArray("observations");
        for (var item : observations) {
            var observation = metrics.addObject().put("id", item.id().name())
                    .put("windowSeconds", Duration.between(item.from(), item.until()).toMillis() / 1000.0)
                    .put("httpRequests", item.httpRequests()).put("p95LatencyMs", item.p95LatencyMs())
                    .put("httpFailureRatio", item.httpFailureRatio());
            if (item.p90LatencyMs() != null) observation.put("p90LatencyMs", item.p90LatencyMs());
            if (item.p99LatencyMs() != null) observation.put("p99LatencyMs", item.p99LatencyMs());
            if (item.httpRequestsPerSecond() != null) observation.put("httpRequestsPerSecond", item.httpRequestsPerSecond());
            if (item.podSpanSeconds() != null) observation.put("podSpanSeconds", item.podSpanSeconds());
            if (item.k6DurationSeconds() != null) observation.put("k6DurationSeconds", item.k6DurationSeconds());
            if (item.rateDenominator() != null) observation.put("rateDenominator", item.rateDenominator());
            if (item.achievedIterationsPerSecond() != null) observation.put("achievedIterationsPerSecond", item.achievedIterationsPerSecond());
            if (item.achievedLoadVerified() != null) observation.put("achievedLoadVerified", item.achievedLoadVerified());
            if (item.cpuUsageMillicores() != null) observation.put("cpuUsageMillicores", item.cpuUsageMillicores());
            if (item.memoryWorkingSetMiB() != null) observation.put("memoryWorkingSetMiB", item.memoryWorkingSetMiB());
            if (item.resourceSource() != null) observation.put("resourceSource", item.resourceSource());
            if (item.resourceAvailable() != null) observation.put("resourceAvailable", item.resourceAvailable());
            if (item.resourceFresh() != null) observation.put("resourceFresh", item.resourceFresh());
        }
        return evidence;
    }

    private static SloContext buildSloContext(Inputs inputs, SavedVerdict verdict) {
        if (inputs == null || inputs.settings() == null) return null;
        String pct = inputs.sloPolicy() != null && inputs.sloPolicy().latencyPercentile() != null
                ? inputs.sloPolicy().latencyPercentile().name() : "P95";
        int latMs = inputs.sloPolicy() != null && inputs.sloPolicy().latencyThresholdMs() != null
                ? inputs.sloPolicy().latencyThresholdMs() : inputs.settings().p95LatencyMs();
        double maxErr = inputs.sloPolicy() != null && inputs.sloPolicy().maximumErrorRatio() != null
                ? inputs.sloPolicy().maximumErrorRatio() : inputs.settings().maximumErrorRatio();
        int warmup = inputs.settings().warmupSeconds();
        int measurement = inputs.measurementSeconds();
        boolean captured = measurementObservation(verdict, EvidenceId.MEASUREMENT_WINDOW).isPresent();
        EvidenceGapKind gapKind;
        String gap;
        if (captured) {
            gapKind = EvidenceGapKind.CAPTURED;
            gap = capturedSummary(verdict);
        } else if (measurement > 0) {
            gapKind = EvidenceGapKind.CAPTURE_OR_PERSISTENCE_FAILED;
            String captureDetail = verdict != null && verdict.evidence() != null && verdict.evidence().captureNote() != null
                    ? " (" + verdict.evidence().captureNote() + ")" : "";
            gap = "A " + measurement + " s post-warm-up window (after " + warmup + " s warm-up) was configured, but terminal-log capture or verdict persistence did not produce valid measurement-window evidence" + captureDetail + ". Verify completed-pod log capture and verdict persistence rather than re-configuring the window.";
        } else {
            gapKind = EvidenceGapKind.NOT_CONFIGURED;
            gap = "No post-warm-up measurement window was configured for this run.";
        }
        List<ResourceConditionSummary> resourceConditions = extractResourceConditions(verdict);
        return new SloContext(pct, latMs, maxErr, warmup, measurement, captured, gap, gapKind,
                verdict == null || verdict.evaluation() == null || verdict.evaluation().validity() == null
                        ? null : verdict.evaluation().validity().valid(),
                resourceConditions);
    }

    private static List<ResourceConditionSummary> extractResourceConditions(SavedVerdict verdict) {
        if (verdict == null || verdict.evaluation() == null || verdict.evaluation().conditions() == null) return List.of();
        var results = new ArrayList<ResourceConditionSummary>();
        for (var c : verdict.evaluation().conditions()) {
            if (c == null || c.metric() == null) continue;
            if ("CPU_USAGE_MILLICORES".equals(c.metric()) || "MEMORY_WORKING_SET_MIB".equals(c.metric())) {
                results.add(new ResourceConditionSummary(
                        c.metric(), c.label(), c.actualValue(), c.thresholdValue(),
                        c.operator(), c.unit(), c.status() == null ? null : c.status().name(),
                        c.source(), c.reason()));
            }
        }
        return List.copyOf(results);
    }

    static String capturedSummary(SavedVerdict verdict) {
        if (measurementObservation(verdict, EvidenceId.MEASUREMENT_WINDOW).isEmpty()) return "";
        var evaluation = verdict.evaluation();
        String summary = "Captured post-warm-up HTTP window with " + verdict.evidence().totalRequests()
                + " requests. Saved verdict: " + verdict.outcome() + ".";
        if (evaluation == null) return summary;
        var reasons = new LinkedHashSet<String>();
        if (evaluation.conditions() != null) {
            for (var condition : evaluation.conditions()) {
                if (condition.status() == SloVerdict.ConditionStatus.INSUFFICIENT_DATA) {
                    String label = condition.label() != null && !condition.label().isBlank()
                            ? condition.label()
                            : humanizeMetric(condition.metric());
                    reasons.add(label + ": " + condition.reason());
                }
            }
        }
        if (evaluation.validity() != null && !evaluation.validity().valid() && evaluation.validity().reasons() != null)
            reasons.addAll(evaluation.validity().reasons());
        return reasons.isEmpty() ? summary : summary + " " + String.join(" ", reasons);
    }

    private static String humanizeMetric(String metric) {
        if (metric == null || metric.isBlank()) return "Metric";
        return switch (metric) {
            case "CPU_USAGE_MILLICORES" -> "Target container CPU usage";
            case "MEMORY_WORKING_SET_MIB" -> "Target container memory working set";
            default -> metric.toLowerCase(java.util.Locale.ROOT).replace('_', ' ');
        };
    }

    private static Optional<Observation> measurementObservation(SavedVerdict savedVerdict, EvidenceId id) {
        if (savedVerdict == null || savedVerdict.evidence() == null) return Optional.empty();
        var ev = savedVerdict.evidence();
        if (ev.warmupExcluded() && ev.totalRequests() != null && ev.totalRequests() > 0
                && nonnegative(ev.p95LatencyMs()) && ratio(ev.errorRatio())
                && validWindow(ev.windowStartAt(), ev.windowEndAt())) {
            double winSecs = Duration.between(ev.windowStartAt(), ev.windowEndAt()).toMillis() / 1000.0;
            // Authoritative iteration rate comes strictly from saved achievedLoadRate when unit is iterations/s; never derive from httpRequestsPerSecond.
            Double achievedIter = ("iterations/s".equals(ev.requestedLoadUnit()) && nonnegative(ev.achievedLoadRate()))
                    ? ev.achievedLoadRate() : null;
            boolean validVerdict = savedVerdict.evaluation() != null
                    && savedVerdict.evaluation().validity() != null
                    && savedVerdict.evaluation().validity().valid();
            boolean verified = achievedIter != null && validVerdict && !ev.generatorSaturated();
            Double cpuMax = (ev.resourceAvailable() && nonnegative(ev.cpuUsageMillicores())) ? ev.cpuUsageMillicores() : null;
            Double memMax = (ev.resourceAvailable() && nonnegative(ev.memoryWorkingSetMiB())) ? ev.memoryWorkingSetMiB() : null;
            String resSource = (ev.resourceSource() != null && !ev.resourceSource().isBlank()) ? ev.resourceSource() : null;
            Boolean resAvail = (cpuMax != null || memMax != null || resSource != null) ? ev.resourceAvailable() : null;
            Boolean resFresh = (cpuMax != null || memMax != null || resSource != null) ? ev.resourceFresh() : null;
            return Optional.of(new Observation(id, ev.windowStartAt(), ev.windowEndAt(),
                    ev.totalRequests(), ev.p95LatencyMs(), ev.errorRatio(), ev.totalThroughputRps(),
                    ev.p90LatencyMs(), ev.p99LatencyMs(), null, winSecs, "measurement_window_seconds",
                    achievedIter, verified, cpuMax, memMax, resSource, resAvail, resFresh));
        }
        return Optional.empty();
    }

    private static List<Observation> observations(RunResults.View view, SavedVerdict savedVerdict) {
        var observations = new ArrayList<Observation>();
        measurementObservation(savedVerdict, EvidenceId.MEASUREMENT_WINDOW).ifPresent(observations::add);
        wholeObservation(view, EvidenceId.WHOLE_RUN).ifPresent(observations::add);
        var window = view.partialHttp();
        if (window != null && window.requestCount() > 0 && window.errorCount() >= 0 && window.errorCount() <= window.requestCount()
                && window.errorRatio() == (double) window.errorCount() / window.requestCount()
                && nonnegative(window.p95LatencyMs()) && Double.isFinite(window.requestsPerSecond()) && window.requestsPerSecond() > 0
                && validWindow(window.windowFrom(), window.windowUntil())) {
            double partialSecs = Duration.between(window.windowFrom(), window.windowUntil()).toMillis() / 1000.0;
            observations.add(new Observation(EvidenceId.PARTIAL_HTTP, window.windowFrom(), window.windowUntil(),
                    window.requestCount(), window.p95LatencyMs(), window.errorRatio(), window.requestsPerSecond(),
                    null, null, null, partialSecs, "partial_window_seconds"));
        }
        return List.copyOf(observations);
    }

    private static Optional<Observation> wholeObservation(RunResults.View view, EvidenceId id) {
        return "AVAILABLE".equals(view.resultState()) ? wholeObservation(view.result(), id) : Optional.empty();
    }

    static boolean usableWhole(RunResults.Saved result) {
        return wholeObservation(result, EvidenceId.WHOLE_RUN).isPresent();
    }

    private static Optional<Observation> wholeObservation(RunResults.Saved result, EvidenceId id) {
        if (result != null && "AVAILABLE".equals(result.evidence().availability())) {
            var evidence = result.evidence();
            var summary = evidence.summary();
            if (summary != null && summary.httpRequests() != null && summary.httpRequests() > 0
                    && summary.httpDurationMs() != null && nonnegative(summary.httpDurationMs().p95())
                    && ratio(summary.k6HttpFailureRate()) && validWindow(evidence.startedAt(), evidence.finishedAt())) {
                Double k6Secs = (summary.durationMs() != null && Double.isFinite(summary.durationMs()) && summary.durationMs() > 0)
                        ? summary.durationMs() / 1000.0
                        : null;
                double podSpan = Duration.between(evidence.startedAt(), evidence.finishedAt()).toMillis() / 1000.0;
                Double wholeRps = k6Secs != null ? summary.httpRequests() / k6Secs : null;
                return Optional.of(new Observation(id, evidence.startedAt(), evidence.finishedAt(),
                        summary.httpRequests(), summary.httpDurationMs().p95(), summary.k6HttpFailureRate(), wholeRps,
                        summary.httpDurationMs().p90(), summary.httpDurationMs().p99(),
                        podSpan, k6Secs, k6Secs != null ? "k6_duration_seconds" : null));
            }
        }
        return Optional.empty();
    }

    private static boolean validWindow(Instant from, Instant until) {
        return from != null && until != null && from.isBefore(until) && !until.isAfter(Instant.now().plusSeconds(5));
    }

    private static boolean nonnegative(Double value) {
        return value != null && Double.isFinite(value) && value >= 0;
    }

    private static boolean ratio(Double value) {
        return nonnegative(value) && value <= 1;
    }

    private List<Finding> findings(String reply, List<Observation> observations, boolean comparing, SloContext sloContext) throws JsonProcessingException {
        var allowedIds = observations.stream().map(Observation::id).toList();
        JsonNode root = json.readerFor(JsonNode.class).with(DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY,
                DeserializationFeature.FAIL_ON_TRAILING_TOKENS).readValue(reply);
        var entries = root.path("findings");
        if (!root.isObject() || root.size() != 1 || !entries.isArray()) throw invalid("invalid_root_shape");
        if (entries.size() > 3) throw invalid("too_many_findings:" + entries.size());
        var findings = new ArrayList<Finding>();
        for (var entry : entries) {
            if (!entry.isObject() || !entry.has("hypothesis") || !entry.has("suggestedCheck") || !entry.has("evidenceIds")) {
                throw invalid("invalid_entry_shape");
            }
            var fieldNames = entry.fieldNames();
            while (fieldNames.hasNext()) {
                if (!ALLOWED_ENTRY_FIELDS.contains(fieldNames.next())) throw invalid("unexpected_entry_field");
            }
            var ids = entry.path("evidenceIds");
            var proposal = entry.path("suggestedChange");
            if (!ids.isArray() || ids.isEmpty() || ids.size() > allowedIds.size()
                    || (comparing && ids.size() != allowedIds.size())) {
                throw invalid("invalid_evidence_ids_count");
            }
            var citations = new ArrayList<EvidenceId>();
            for (var value : ids) {
                if (!value.isTextual()) throw invalid("non_textual_evidence_id");
                EvidenceId id;
                try {
                    id = EvidenceId.valueOf(value.textValue());
                } catch (IllegalArgumentException unknown) {
                    throw invalid("unknown_evidence_id");
                }
                if (!allowedIds.contains(id) || citations.contains(id)) throw invalid("unallowed_or_duplicate_evidence_id");
                citations.add(id);
            }
            SuggestedChange change = null;
            if (!proposal.isMissingNode() && !proposal.isNull()) {
                if (!proposal.isTextual()) throw invalid("non_textual_suggested_change");
                SuggestedChange selected;
                try {
                    selected = SuggestedChange.valueOf(proposal.textValue());
                } catch (IllegalArgumentException unknown) {
                    throw invalid("unknown_suggested_change");
                }
                var cited = observations.stream().filter(observation -> citations.contains(observation.id())).toList();
                if (selected.supportedBy(cited, comparing, sloContext)) change = selected;
            }
            findings.add(new Finding(text(entry.path("hypothesis"), "hypothesis"),
                    text(entry.path("suggestedCheck"), "suggestedCheck"), List.copyOf(citations), change));
        }
        return List.copyOf(findings);
    }

    private String text(JsonNode node, String field) {
        String value = node.isTextual() ? node.textValue().strip() : "";
        if (value.isEmpty()) throw invalid("text_empty_" + field);
        if (value.length() > MAX_FINDING_TEXT_LENGTH) throw invalid("text_too_long_" + field + "_" + value.length());
        if (suggestions.containsCredentials(value)) throw invalid("text_contains_credentials_" + field);
        if (recommendsResourceTuning(value)) throw invalid("text_disallowed_resource_tuning_" + field);
        if (value.codePoints().anyMatch(Character::isISOControl)) throw invalid("text_control_char_" + field);
        return value;
    }

    static boolean recommendsResourceTuning(String text) {
        return RESOURCE_TUNING_ACTION_FIRST.matcher(text).find()
                || RESOURCE_TUNING_TARGET_FIRST.matcher(text).find()
                || RESOURCE_TUNING_UNITS.matcher(text).find();
    }

    private ObjectNode schema(List<Observation> observations, boolean comparing, SloContext sloContext) {
        var schema = json.createObjectNode().put("type", "object").put("additionalProperties", false);
        schema.putArray("required").add("findings");
        var items = schema.putObject("properties").putObject("findings").put("type", "array").put("maxItems", 3)
                .putObject("items").put("type", "object").put("additionalProperties", false);
        items.putArray("required").add("hypothesis").add("suggestedCheck").add("evidenceIds");
        var contents = items.putObject("properties");
        contents.putObject("hypothesis").put("type", "string");
        contents.putObject("suggestedCheck").put("type", "string");
        var citations = contents.putObject("evidenceIds").put("type", "array").put("minItems", comparing ? observations.size() : 1)
                .put("maxItems", observations.size())
                .putObject("items").put("type", "string").putArray("enum");
        observations.forEach(observation -> citations.add(observation.id().name()));
        var supportedChanges = new ArrayList<String>();
        for (var change : SuggestedChange.values()) {
            if (change.supportedBy(observations, comparing, sloContext)) supportedChanges.add(change.name());
        }
        if (!supportedChanges.isEmpty()) {
            var changes = contents.putObject("suggestedChange").put("type", "string").putArray("enum");
            supportedChanges.forEach(changes::add);
        }
        return schema;
    }

    private static final class InvalidFindingException extends IllegalArgumentException {
        private final String reason;
        InvalidFindingException(String reason) {
            super("Invalid run analysis response.");
            this.reason = reason;
        }
        String reason() { return reason; }
    }

    private static InvalidFindingException invalid(String reason) { return new InvalidFindingException(reason); }

    private static String requestId() {
        String id = MDC.get("loadpilot.requestId");
        return id == null || id.isBlank() ? "-" : id;
    }

    private static Report report(Status status, RunResults.View view, List<Observation> observations, List<Finding> findings, Comparison comparison, SloContext sloContext) {
        return new Report(status, view.status(), view.verdict(), observations, findings, comparison, null, sloContext);
    }
}
