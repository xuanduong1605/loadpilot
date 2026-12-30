package dev.loadpilot.ai;

import com.fasterxml.jackson.annotation.JsonInclude;
import dev.loadpilot.ai.AssistantProvider.Issue;
import dev.loadpilot.experiments.ExperimentLibrary;
import dev.loadpilot.experiments.ExperimentSnapshots;
import dev.loadpilot.experiments.RunResults;
import dev.loadpilot.measurements.MeasurementService;
import dev.loadpilot.reporting.RunCompatibility;
import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import java.security.Principal;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.function.Supplier;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api/assistant")
public class AssistantApi {
    public enum Task { ASK, SCRIPT, STATUS, START, RESULT, EDIT, REPORT }
    public enum Destination { SYSTEMS, SCRIPTS, SCRIPT_EDITOR, RUNS, RUN_MONITOR, RUN_EVIDENCE, INPUTS, INPUT_REVIEW, SETUP }
    public enum ResponseSource { BUILT_IN_ONLY, GEMINI, FALLBACK_AFTER_PROVIDER_ISSUE }

    public record Link(Destination destination, UUID recordId, Integer version, String label) {}
    public record Reply(String text, List<Link> links, String suggestion, boolean providerUnavailable,
                        @JsonInclude(JsonInclude.Include.NON_NULL) AssistantRunAnalysis.Report analysis,
                        @JsonInclude(JsonInclude.Include.NON_NULL) Issue providerIssue,
                        @JsonInclude(JsonInclude.Include.NON_NULL) Boolean reportFollowUp,
                        @JsonInclude(JsonInclude.Include.NON_NULL) ResponseSource responseSource) {
        public Reply(String text, List<Link> links, String suggestion, boolean providerUnavailable,
                     AssistantRunAnalysis.Report analysis, Issue providerIssue, Boolean reportFollowUp) {
            this(text, links, suggestion, providerUnavailable, analysis, providerIssue, reportFollowUp, null);
        }
    }
    public record Message(@NotNull UUID requestId, @NotNull @Min(0) @Max(50) Integer expectedTurns,
                          @NotBlank @Size(max = 2000) String text, @NotNull Task task, UUID recordId) {}
    public record AnalysisRequest(@NotNull UUID requestId, @NotNull @Min(0) @Max(50) Integer expectedTurns,
                                  @NotNull UUID runId, UUID comparisonRunId) {
        public AnalysisRequest(UUID requestId, Integer expectedTurns, UUID runId) {
            this(requestId, expectedTurns, runId, null);
        }
    }
    public record Turn(int number, UUID requestId, String text, Task task, UUID recordId,
                       Reply reply, OffsetDateTime createdAt) {}
    public record Summary(UUID id, String title, int turnCount, OffsetDateTime updatedAt) {}
    public record History(List<Summary> items, boolean hasMore) {}
    public record Conversation(Summary summary, List<Turn> turns) {}
    public record Sent(Summary summary, Turn turn) {}
    public record Capabilities(boolean providerAvailable, String providerName, boolean storedInPlatform, List<String> analysisFields) {
        public Capabilities(boolean providerAvailable) {
            this(providerAvailable, providerAvailable ? "AI Assistant" : "Not configured", true,
                    List.of("configured SLO percentile & threshold", "planned warm-up & measurement window",
                            "measurement-window / whole-run / partial HTTP counts", "p90/p95/p99 latency, error ratio & achieved RPS"));
        }
    }
    public record IneligibleRun(UUID id, String targetName, String scriptName, Integer scriptVersion,
                                OffsetDateTime listedAt, List<String> reasons) {}

    private static final DateTimeFormatter TITLE_UTC = DateTimeFormatter.ofPattern("dd MMM HH:mm 'UTC'", Locale.ENGLISH)
            .withZone(ZoneOffset.UTC);

    private final AssistantHistory history;
    private final AssistantGuide guide;
    private final AssistantSuggestions suggestions;
    private final AssistantRunAnalysis runAnalysis;
    private final ExperimentLibrary library;
    private final RunResults results;
    private final MeasurementService measurements;

    public AssistantApi(AssistantHistory history, AssistantGuide guide, AssistantSuggestions suggestions, AssistantRunAnalysis runAnalysis,
                        ExperimentLibrary library, RunResults results) {
        this(history, guide, suggestions, runAnalysis, library, results, null);
    }

    @Autowired
    public AssistantApi(AssistantHistory history, AssistantGuide guide, AssistantSuggestions suggestions, AssistantRunAnalysis runAnalysis,
                        ExperimentLibrary library, RunResults results, MeasurementService measurements) {
        this.history = history;
        this.guide = guide;
        this.suggestions = suggestions;
        this.runAnalysis = runAnalysis;
        this.library = library;
        this.results = results;
        this.measurements = measurements;
    }

    @GetMapping("/capabilities")
    public Capabilities capabilities() {
        return new Capabilities(suggestions.available());
    }

    @GetMapping("/conversations")
    public History history(@RequestParam(defaultValue = "0") int offset, Principal actor) {
        if (offset < 0) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Use a nonnegative history offset.");
        return history.list(actor.getName(), offset);
    }

    @GetMapping("/conversations/{id}")
    public Conversation conversation(@PathVariable UUID id, Principal actor) {
        return history.conversation(id, actor.getName());
    }

    @GetMapping("/runs/{id}/comparison-options")
    public ExperimentLibrary.Page comparisonOptions(@PathVariable UUID id, @RequestParam(defaultValue = "0") int offset, Principal actor) {
        if (offset < 0) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Use a nonnegative history offset.");
        String operator = actor.getName();
        var view = guide.ownedRunResult(id, operator);
        if (!"COMPLETED".equals(view.status()) || !AssistantRunAnalysis.usableWhole(view.result())) {
            return new ExperimentLibrary.Page(List.of(), false);
        }
        var baseline = guide.runInputs(id);
        if (!AssistantRunAnalysis.comparable(baseline, baseline)) return new ExperimentLibrary.Page(List.of(), false);
        final int pageSize = 20;
        final int batchSize = 40;
        var items = new ArrayList<ExperimentLibrary.Entry>(pageSize);
        int matched = 0;
        int scanOffset = 0;
        boolean hasMore = false;
        while (scanOffset < 400) {
            var batch = library.comparisonCandidates(operator, id, baseline.target().id(), scanOffset, batchSize);
            if (batch.isEmpty()) break;
            var inputs = guide.inputsFor(batch);
            var saved = guide.resultsFor(batch);
            for (var candidate : batch) {
                var candidateInputs = inputs.get(candidate.snapshotId()).get();
                if (!AssistantRunAnalysis.comparable(baseline, candidateInputs)) continue;
                if (!usable(saved, candidate)) continue;
                if (matched < offset) {
                    matched++;
                    continue;
                }
                if (items.size() < pageSize) {
                    items.add(candidate.entry());
                } else {
                    hasMore = true;
                    break;
                }
            }
            if (hasMore || batch.size() < batchSize) break;
            scanOffset += batch.size();
        }
        return new ExperimentLibrary.Page(List.copyOf(items), hasMore);
    }

    @GetMapping("/runs/{id}/comparison-mismatches")
    public List<IneligibleRun> comparisonMismatches(@PathVariable UUID id, Principal actor) {
        String operator = actor.getName();
        guide.ownedRunResult(id, operator);
        var baseline = guide.runInputs(id);
        var batch = library.recentSameTargetCompletedRuns(operator, id, baseline.target().id(), 10);
        var inputs = guide.inputsFor(batch);
        var saved = guide.resultsFor(batch);
        var out = new ArrayList<IneligibleRun>();
        for (var candidate : batch) {
            var candidateInputs = inputs.get(candidate.snapshotId()).get();
            boolean inputsMatch = AssistantRunAnalysis.comparable(baseline, candidateInputs);
            boolean hasUsableResult = usable(saved, candidate);
            if (inputsMatch && hasUsableResult) continue;
            var reasons = new ArrayList<String>();
            if (!inputsMatch) {
                var compat = RunCompatibility.check(id, baseline, candidate.entry().id(), candidateInputs);
                if (compat.mismatches().isEmpty()) {
                    reasons.add("Target revision, load profile, or execution bounds differ.");
                } else {
                    reasons.addAll(compat.mismatches());
                }
            }
            if (!hasUsableResult) {
                reasons.add("No usable whole-run HTTP summary recorded.");
            }
            out.add(new IneligibleRun(candidate.entry().id(), candidate.entry().targetName(),
                    candidate.entry().scriptName(), candidate.entry().scriptVersion(),
                    candidate.entry().listedAt(), List.copyOf(reasons)));
        }
        return List.copyOf(out);
    }

    private static boolean usable(Map<UUID, Supplier<RunResults.Saved>> saved, ExperimentLibrary.ComparisonCandidate candidate) {
        var result = saved.get(candidate.entry().id());
        return result != null && AssistantRunAnalysis.usableWhole(result.get());
    }

    @PostMapping("/conversations/{id}/messages")
    public Sent send(@PathVariable UUID id, @Valid @RequestBody Message request, Principal actor) {
        if (request.text().codePoints().anyMatch(cp -> Character.isISOControl(cp) && cp != '\n' && cp != '\r' && cp != '\t'))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Remove control characters from the message.");
        if (suggestions.containsCredentials(request.text()))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Remove credentials from your message before sending it.");
        String operator = actor.getName();
        var state = history.inspect(id, operator, request);
        if (state.replay() != null) return replay(state.replay(), false);
        var report = request.task() == Task.REPORT ? runAnalysis.followUp(history.report(id, operator, request.recordId())) : null;
        var answer = guide.answer(request.task(), request.recordId(), request.text(), operator);
        var suggestion = suggestions.suggest(operator, request, answer, state.recent(), report);
        var responseSource = suggestion.issue() != null ? ResponseSource.FALLBACK_AFTER_PROVIDER_ISSUE
                : suggestion.text() != null ? ResponseSource.GEMINI
                : ResponseSource.BUILT_IN_ONLY;
        suggestions.recordReply(report == null ? "chat" : "report_followup", responseSource, suggestion.issue());
        var reply = new Reply(answer.text(), answer.links(), suggestion.text(), suggestion.issue() != null, null,
                suggestion.issue(), report == null ? null : true, responseSource);
        return replay(history.append(id, operator, request, reply), false);
    }

    @PostMapping("/conversations/{id}/analysis")
    public Sent analyze(@PathVariable UUID id, @Valid @RequestBody AnalysisRequest input, Principal actor) {
        String operator = actor.getName();
        UUID comparisonId = input.comparisonRunId();
        if (input.runId().equals(comparisonId)) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Choose two different runs.");
        boolean comparing = comparisonId != null;
        var request = new Message(input.requestId(), input.expectedTurns(), comparing ? "Compare saved run evidence with AI assistant."
                : "Analyze saved run evidence with AI assistant.", Task.RESULT, input.runId());
        var state = history.inspect(id, operator, request);
        if (state.replay() != null) return analysisReplay(state.replay(), comparisonId);
        var view = guide.ownedRunResult(input.runId(), operator);
        ExperimentSnapshots.Inputs runInputs = null;
        if (comparing) {
            runInputs = guide.runInputs(input.runId());
        } else {
            try {
                runInputs = guide.runInputs(input.runId());
            } catch (RuntimeException unavailable) {
                runInputs = null;
            }
        }
        var savedVerdict = measurements == null ? null : measurements.find(input.runId());
        var candidateVerdict = comparing && measurements != null ? measurements.find(comparisonId) : null;
        var report = comparing ? runAnalysis.compare(operator, view, guide.ownedRunResult(comparisonId, operator),
                runInputs, guide.runInputs(comparisonId), savedVerdict, candidateVerdict)
                : runAnalysis.analyze(operator, view, runInputs, savedVerdict);
        var links = comparing ? List.of(new Link(Destination.RUN_EVIDENCE, input.runId(), null, "Open baseline evidence"),
                new Link(Destination.RUN_EVIDENCE, comparisonId, null, "Open comparison evidence"))
                : List.of(new Link(Destination.RUN_EVIDENCE, input.runId(), null, "Open run evidence"));
        String text = report.status() == AssistantRunAnalysis.Status.INSUFFICIENT_DATA
                ? (comparing ? "Both runs need a saved whole-run HTTP summary for comparison." : "There is insufficient saved HTTP evidence for analysis.")
                : (comparing ? "Review the paired historical HTTP observations and each recorded SLO verdict below."
                : "Review the saved HTTP observations and recorded SLO verdict below.");
        if (comparing && report.status() != AssistantRunAnalysis.Status.INSUFFICIENT_DATA
                && report.observations().stream().anyMatch(o -> o.id() == AssistantRunAnalysis.EvidenceId.WHOLE_RUN)) {
            text += " Whole-run figures include warm-up and cannot establish SLO breaches.";
        }
        var responseSource = report.status() == AssistantRunAnalysis.Status.READY ? ResponseSource.GEMINI
                : report.status() == AssistantRunAnalysis.Status.PROVIDER_UNAVAILABLE ? ResponseSource.FALLBACK_AFTER_PROVIDER_ISSUE
                : ResponseSource.BUILT_IN_ONLY;
        suggestions.recordReply(comparing ? "comparison" : "analysis", responseSource, report.providerIssue());
        var reply = new Reply(text, links, null,
                report.status() == AssistantRunAnalysis.Status.PROVIDER_UNAVAILABLE, report, report.providerIssue(), null, responseSource);
        String title = analysisTitle(comparing, input.runId(), runInputs, report);
        return analysisReplay(history.append(id, operator, request, reply, title), comparisonId);
    }

    static String analysisTitle(boolean comparing, UUID runId, ExperimentSnapshots.Inputs runInputs, AssistantRunAnalysis.Report report) {
        String service = runInputs != null && runInputs.target() != null
                && runInputs.target().name() != null && !runInputs.target().name().isBlank()
                ? runInputs.target().name().strip().replaceAll("\\s+", " ")
                : "Run " + runId.toString().substring(0, 8);
        Instant observedAt = report.observations().isEmpty() ? null : report.observations().getFirst().from();
        String when = observedAt == null ? "" : " · " + TITLE_UTC.format(observedAt);
        String result = " · " + verdictLabel(report.verdict())
                + (comparing && report.comparison() != null ? " vs " + verdictLabel(report.comparison().verdict()) : "") + when;
        // Shorten the service, never the result, to fit the stored title.
        int room = AssistantHistory.MAX_TITLE - result.length();
        if (service.codePointCount(0, service.length()) > room)
            service = service.substring(0, service.offsetByCodePoints(0, room - 1)).stripTrailing() + "…";
        return service + result;
    }

    private static String verdictLabel(String verdict) {
        if (verdict == null || verdict.isBlank()) return "Unevaluated";
        return switch (verdict.toUpperCase(Locale.ROOT)) {
            case "PASS", "PASSED" -> "Pass";
            case "FAIL", "FAILED" -> "Fail";
            case "INSUFFICIENT_DATA" -> "Insufficient data";
            case "UNEVALUATED" -> "Unevaluated";
            case "EVALUATING" -> "Evaluating";
            default -> {
                String lower = verdict.toLowerCase(Locale.ROOT).replace('_', ' ');
                yield Character.toUpperCase(lower.charAt(0)) + lower.substring(1);
            }
        };
    }

    private static Sent analysisReplay(Sent saved, UUID requestedComparison) {
        var comparison = replay(saved, true).turn().reply().analysis().comparison();
        if (!Objects.equals(requestedComparison, comparison == null ? null : comparison.runId())) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "This request ID was used with a different comparison run.");
        }
        return saved;
    }

    private static Sent replay(Sent replay, boolean analysisRequest) {
        if ((replay.turn().reply().analysis() != null) != analysisRequest) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "This request ID was used for a different Assistant action.");
        }
        return replay;
    }
}
