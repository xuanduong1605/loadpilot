package dev.loadpilot.ai;

import dev.loadpilot.ai.AssistantApi.Destination;
import dev.loadpilot.ai.AssistantApi.Link;
import dev.loadpilot.ai.AssistantApi.Task;
import dev.loadpilot.experiments.ExperimentDrafts;
import dev.loadpilot.experiments.ExperimentSnapshots;
import dev.loadpilot.experiments.RunIntents;
import dev.loadpilot.experiments.RunResults;
import dev.loadpilot.measurements.MeasurementService;
import dev.loadpilot.scenarios.ScenarioStore;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.List;
import java.util.Locale;
import java.util.UUID;
import java.util.regex.Pattern;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;

@Component
class AssistantGuide {
    private static final Pattern RECORD_ID = Pattern.compile("(?i)\\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\\b");
    private static final Pattern LATEST_RUN = Pattern.compile("(?i)\\b(?:my|the) (?:latest|most recent) (?:test(?: run)?|run)\\b");
    private static final Pattern NAMED_RUN = Pattern.compile("(?i)\\b(?:for|of|about|called|named)\\s+(.+?)\\s*[.?!]*$");
    private static final DateTimeFormatter UTC_DATE_TIME = DateTimeFormatter.ofPattern("dd MMM yyyy, HH:mm:ss 'UTC'", Locale.ENGLISH)
            .withZone(ZoneOffset.UTC);
    private static final DateTimeFormatter UTC_DATE_START = DateTimeFormatter.ofPattern("dd MMM yyyy, HH:mm:ss", Locale.ENGLISH)
            .withZone(ZoneOffset.UTC);
    private static final DateTimeFormatter UTC_TIME = DateTimeFormatter.ofPattern("HH:mm:ss 'UTC'", Locale.ENGLISH)
            .withZone(ZoneOffset.UTC);
    private final JdbcTemplate db;
    private final ScenarioStore scripts;
    private final ExperimentDrafts.Store drafts;
    private final ExperimentSnapshots.Store snapshots;
    private final RunIntents runs;
    private final RunResults results;
    private final MeasurementService measurements;

    AssistantGuide(JdbcTemplate db, ScenarioStore scripts, ExperimentDrafts.Store drafts,
                   ExperimentSnapshots.Store snapshots, RunIntents runs, RunResults results) {
        this(db, scripts, drafts, snapshots, runs, results, null);
    }

    @Autowired
    AssistantGuide(JdbcTemplate db, ScenarioStore scripts, ExperimentDrafts.Store drafts,
                   ExperimentSnapshots.Store snapshots, RunIntents runs, RunResults results,
                   MeasurementService measurements) {
        this.db = db;
        this.scripts = scripts;
        this.drafts = drafts;
        this.snapshots = snapshots;
        this.runs = runs;
        this.results = results;
        this.measurements = measurements;
    }

    record Answer(String text, List<Link> links, String facts, boolean offerAdvice) {}

    Answer answer(Task task, UUID selected, String text, String operator) {
        String question = text.toLowerCase(Locale.ROOT);
        Task resolved = task == Task.ASK ? intent(question) : task;
        var matcher = RECORD_ID.matcher(text);
        UUID id = selected != null ? selected : resolved != Task.ASK && matcher.find() ? UUID.fromString(matcher.group()) : null;
        if ((resolved == Task.STATUS || resolved == Task.RESULT) && selected == null && id != null && matcher.find()) {
            return clarifyRun();
        }
        return switch (resolved) {
            case ASK -> faq(question);
            case SCRIPT -> script(id);
            case STATUS -> runAnswer(id, text, operator, false);
            case START -> start(id, operator);
            case RESULT -> runAnswer(id, text, operator, true);
            case EDIT -> edit(id, operator);
            case REPORT -> answer("This reply uses the selected saved report. Check its observations and recorded verdict in this chat.", true);
        };
    }

    private static Task intent(String question) {
        if (matches(question, "run status", "test status", "status of my run", "status of my latest run", "status of this run",
                "status of my test", "status of this test", "run progress", "test progress", "still running", "test finish", "run finish", "status for run"))
            return Task.STATUS;
        if (matches(question, "run result", "test result", "saved result", "analyze results", "analyze my run", "analyze this run"))
            return Task.RESULT;
        if (LATEST_RUN.matcher(question).find()) {
            if (matches(question, "status", "progress", "still running", "finish", "finished")) return Task.STATUS;
            if (matches(question, "result", "analyz", "summar", "explain", "perform", "latency", "metric", "verdict", "slo", "fail", "pass", "happen", "why"))
                return Task.RESULT;
        }
        if (matches(question, "start a test", "start the test", "start a run", "start the run", "run a test", "run the test", "run tests", "launch")) return Task.START;
        if (matches(question, "edit", "change", "modify", "adjust", "draft", "write", "create", "update")) {
            if (matches(question, "script", "scenario", "k6")) return Task.SCRIPT;
            if (matches(question, "experiment", "test", "load", "threshold", "slo")) return Task.EDIT;
        }
        return Task.ASK;
    }

    private static Answer faq(String question) {
        if (matches(question, " example", "fictional", "hypothetical") && matches(question, "k6", "script", "scenario"))
            return answer("Use the script editor to draft and check a k6 scenario before saving and approving it. Loadpilot scripts require `export default function ()` with approved read-only GET/HEAD checks, while load rate, stages, warm-up, and SLOs are platform-controlled experiment settings.", true,
                    link(Destination.SCRIPT_EDITOR, "Open script editor"));
        if (matches(question, "optimiz", "faster", "improve throughput", "reduce latency", "tune k6", "multi-endpoint",
                "per-check", "per check", "per-endpoint", "per endpoint", "by endpoint", "by check",
                "isolate", "diagnos", "bottleneck", "tag ", "tags", "tagged", "tagging", "improve p99", "improve p95", "improve p90")
                && matches(question, "k6", "script", "scenario", "load", "p99", "p95", "p90", "latency", "percentile", "check", "endpoint", "slo", "throughput"))
            return answer("Keep the same SLO policy and approved `export default function ()` read-only GET/HEAD script by default, with load rate, stages, warm-up, and thresholds configured in Experiment Setup rather than `export const options`. Loadpilot run views, SLO verdicts, and reports record aggregate HTTP percentiles (overall p90/p95/p99)—not per-check or tag-grouped percentiles. Requests with a literal `name` tag are also listed separately on the run page and in reports; other tags give no breakdown. To diagnose a single endpoint under the same SLO, run separately approved single-check diagnostic scripts (noting that keeping `iterations/s` fixed lowers `requests/s` relative to a multi-check script, while matching `requests/s` requires changing `iterations/s`) or inspect a verified external telemetry/trace source. Treat optimization ideas as unverified hypotheses until confirmed by matched measured runs.", true,
                    link(Destination.SCRIPT_EDITOR, "Open script editor"), link(Destination.SETUP, "Open experiment setup"));
        if (matches(question, "approv", "validation", "validate", "hash"))
            return answer("Save a script version, run the checks, then approve that exact version and hash. After you edit the script, save and review the new version before selecting it in an experiment.", false, link(Destination.SCRIPTS, "Open scripts"));
        if (matches(question, "unevaluated", "whole-run summary", "partial window", "partial evidence", "insufficient data"))
            return answer("A completed run can still have an unevaluated SLO. The whole-run k6 summary includes warm-up, and a saved partial window covers only part of the run. An SLO verdict requires valid evidence for the required measurement window. Open the run and inspect the evidence availability and window before interpreting its metrics.", false,
                    link(Destination.RUNS, "Choose a run to inspect its evidence"));
        if (matches(question, "warm-up", "warmup", "measurement window"))
            return answer("Run duration includes warm-up. Set warm-up shorter than the duration. The measurement window starts after warm-up. Adaptive trials use the full post-warm-up window. For a ramp or spike, set the window on a constant peak plateau and exclude recovery.", false,
                    link(Destination.SETUP, "Review the load profile"));
        if (matches(question, "iterations/s", "iterations per second", "requests per second", "requests/s", "requested load", "achieved load"))
            return answer("Load settings use k6 iterations per second. An iteration can make multiple HTTP requests, so requests per second measures a different quantity. The load profile shows the requested rate. Use measured evidence to see what the generator achieved.", false,
                    link(Destination.SETUP, "Review load settings"), link(Destination.RUNS, "Choose a run to inspect its evidence"));
        if (matches(question, "run budget", "time budget", "run limits", "repetitions", "generator resources"))
            return answer("Run and time budgets must cover the repetitions at a tested load. Allow for startup, run duration including warm-up, shutdown, and configured retries. Generator CPU and memory limits apply to the load generator. Review the effective attempt limits before finalizing inputs.", false,
                    link(Destination.SETUP, "Review run and generator limits"));
        if (matches(question, "finalized inputs", "input snapshot", "saved input"))
            return answer("Finalized inputs capture the exact saved settings and approved script for a run. To change settings, edit the draft, save it, and review and finalize a new snapshot. Earlier runs retain their original inputs.", false,
                    link(Destination.SETUP, "Open experiment setup"), link(Destination.INPUTS, "Browse finalized inputs"));
        if (matches(question, "connect", "register", "system", "target", "grafana"))
            return answer("Register your application in Systems. Open its settings to check the API, Kubernetes and monitoring connections separately. Use the diagnostics to see which connection needs attention.", false, link(Destination.SYSTEMS, "Open systems"));
        if (matches(question, "percentile", "p95", "p99", "slo", "verdict"))
            return answer("A latency percentile describes the distribution of observed requests. For example, p95 is the latency at or below which about 95% of observations fall. An SLO verdict requires valid evidence from the required measurement window. Open a run to inspect its evidence or Setup to review thresholds.", false, link(Destination.RUNS, "View runs"), link(Destination.SETUP, "Open experiment setup"));
        if (matches(question, "stop", "cancel"))
            return answer("Open the run monitor, select Stop run and confirm the request. Watch the run status for confirmed termination and inspect any retained evidence.", false, link(Destination.RUNS, "Choose a run"));
        return answer("Ask about a specific setup step, script change, or run result. For a particular saved record, include its ID or open the relevant page below.", true,
                link(Destination.SCRIPTS, "Open scripts"), link(Destination.RUNS, "Browse experiments"));
    }

    private Answer script(UUID id) {
        if (id == null) return answer("Describe the behavior and checks you want to change, including the intended load pattern. Open the script editor to draft your changes, then save, check and approve the exact version you want to use.", true,
                link(Destination.SCRIPTS, "Choose a saved script"), link(Destination.SCRIPT_EDITOR, "Open a new script"));
        var saved = scripts.latest(id);
        return answer("Open version %d of the selected script. Edit the scenario in the script editor and save a new version, then run validation and review its approval.".formatted(saved.version()), true,
                new Link(Destination.SCRIPT_EDITOR, id, saved.version(), "Open script version " + saved.version()));
    }

    private Answer edit(UUID id, String operator) {
        if (id == null) return answer("Choose a saved draft to change its load profile, thresholds, script or execution limits. Save the changes and review the exact inputs before finalizing a new snapshot.", true,
                link(Destination.RUNS, "Find a saved draft"), link(Destination.SETUP, "Open experiment setup"));
        requireOwned(RecordType.DRAFT, id, operator);
        var draft = drafts.get(id);
        var settings = draft.settings();
        String review = "Open draft revision %d to review the requested changes. Save the updated draft and finalize a new input snapshot when it is ready.".formatted(draft.revision());
        String facts = String.format(Locale.ROOT, "Draft revision %d. Load bounds: %d–%d iterations/s. Run duration: %d s, including %d s of warm-up.",
                draft.revision(), settings.minimumRate(), settings.maximumRate(), settings.durationSeconds(), settings.warmupSeconds());
        return new Answer(review, List.of(new Link(Destination.SETUP, id, null, "Edit saved draft")), facts, true);
    }

    private Answer start(UUID id, String operator) {
        String steps = "To prepare a run, review the finalized inputs and confirm that the runtime and monitoring checks are current. Starting a run requires the operator and the platform’s execution checks.";
        if (id == null) return answer(steps, false, link(Destination.INPUTS, "Choose finalized inputs"));
        requireOwned(RecordType.SNAPSHOT, id, operator);
        var snapshot = snapshots.get(id);
        return answer(steps + " The selected inputs are from draft revision " + snapshot.inputs().draftRevision() + ".", false,
                new Link(Destination.INPUT_REVIEW, id, null, "Review finalized inputs"));
    }

    private Answer status(UUID id) {
        if (id == null) return answer("Your experiment history has no test runs yet. Once a run is recorded, you can check its current status and monitor it here.", false, link(Destination.RUNS, "Open experiment history"));
        var run = runs.get(id);
        String worker = run.workerState() == null ? "awaiting worker observation" : label(run.workerState());
        return answer("Run status is %s. Worker state: %s. SLO verdict: %s.".formatted(label(run.status().name()), worker, label(run.verdict())), false,
                new Link(Destination.RUN_MONITOR, id, null, "Open run monitor"), link(Destination.RUNS, "Choose another run"));
    }

    private Answer result(UUID id) {
        if (id == null) return answer("Your experiment history has no runs to analyze yet. Saved results appear after the platform collects evidence for a run.", false, link(Destination.RUNS, "Open experiment history"));
        var view = results.read(id);
        var savedVerdict = measurements == null ? null : measurements.find(id);
        ExperimentSnapshots.Inputs runInputs = null;
        try { runInputs = runInputs(id); } catch (RuntimeException unavailable) { runInputs = null; }
        var evidence = new Link(Destination.RUN_EVIDENCE, id, null, "Open run evidence");
        String state = "Run status: %s. SLO verdict: %s.".formatted(label(view.status()), label(view.verdict()));
        if ("EVALUATING".equals(view.verdict()) && savedVerdict == null) {
            return new Answer("The worker completed. Loadpilot is still collecting the measurement window. Check the saved verdict after evaluation.",
                    List.of(evidence), state, false);
        }
        var facts = new StringBuilder(state);
        if (runInputs != null && runInputs.settings() != null) {
            String pct = runInputs.sloPolicy() != null && runInputs.sloPolicy().latencyPercentile() != null
                    ? runInputs.sloPolicy().latencyPercentile().name().toLowerCase(Locale.ROOT) : "p95";
            int latMs = runInputs.sloPolicy() != null && runInputs.sloPolicy().latencyThresholdMs() != null
                    ? runInputs.sloPolicy().latencyThresholdMs() : runInputs.settings().p95LatencyMs();
            double maxErr = runInputs.sloPolicy() != null && runInputs.sloPolicy().maximumErrorRatio() != null
                    ? runInputs.sloPolicy().maximumErrorRatio() : runInputs.settings().maximumErrorRatio();
            facts.append(String.format(Locale.ROOT,
                    " Configured SLO: %s <= %d ms, max error <= %.2f%%, planned warm-up %d s, measurement window %d s.",
                    pct, latMs, maxErr * 100, runInputs.settings().warmupSeconds(), runInputs.measurementSeconds()));
        }
        if (savedVerdict != null && savedVerdict.evidence() != null && savedVerdict.evaluation() != null) {
            var ev = savedVerdict.evidence();
            var eval = savedVerdict.evaluation();
            facts.append(" ").append(AssistantRunAnalysis.capturedSummary(savedVerdict));
            facts.append(" Persisted measurement window (").append(ev.scope())
                    .append(", warm-up excluded=").append(ev.warmupExcluded()).append("): ");
            if (ev.coverageRatio() != null) facts.append(String.format(Locale.ROOT, "coverage=%.1f%%, ", ev.coverageRatio() * 100));
            if (ev.totalRequests() != null) facts.append(ev.totalRequests()).append(" requests, ");
            if (eval.selectedLatencyMs() != null && eval.selectedLatencyPercentile() != null)
                facts.append(String.format(Locale.ROOT, "%s=%.2f ms, ", eval.selectedLatencyPercentile().toLowerCase(Locale.ROOT), eval.selectedLatencyMs()));
            if (eval.errorRatio() != null) facts.append(String.format(Locale.ROOT, "error=%.2f%%, ", eval.errorRatio() * 100));
            if (eval.totalThroughputRps() != null) facts.append(String.format(Locale.ROOT, "throughput=%.2f req/s, ", eval.totalThroughputRps()));
            facts.append("outcome=").append(savedVerdict.outcome()).append(".");
            if (ev.captureNote() != null && !ev.captureNote().isBlank()) {
                facts.append(" Capture note: ").append(ev.captureNote());
            }
            if (ev.resourceSource() != null && !ev.resourceSource().isBlank() && !ev.resourceAvailable()) {
                facts.append(" Target resource diagnostic: ").append(ev.resourceSource());
                if (runInputs != null && runInputs.target() != null) {
                    facts.append(" (scope: ")
                            .append(runInputs.target().namespace()).append("/")
                            .append(runInputs.target().deployment()).append(" container=")
                            .append(runInputs.target().container()).append(").");
                }
            }
        } else if (runInputs != null && runInputs.measurementSeconds() > 0) {
            facts.append(" Post-warm-up measurement window was configured, but no persisted measurement-window verdict row exists yet (check completed-pod log capture and verdict persistence).");
        }
        if (view.result() != null && "AVAILABLE".equals(view.resultState())) {
            var saved = view.result().evidence();
            var summary = saved.summary();
            Double k6Secs = summary.durationMs() != null && summary.durationMs() > 0 ? summary.durationMs() / 1000.0 : null;
            Double podSecs = saved.startedAt() != null && saved.finishedAt() != null
                    ? Duration.between(saved.startedAt(), saved.finishedAt()).toMillis() / 1000.0 : null;
            Double rps = k6Secs != null ? summary.httpRequests() / k6Secs : null;
            String p99Part = summary.httpDurationMs().p99() != null
                    ? String.format(Locale.ROOT, ", p99 %.2f ms", summary.httpDurationMs().p99()) : "";
            String rpsPart = rps != null ? String.format(Locale.ROOT, " (%.2f req/s over %.2f s k6 duration", rps, k6Secs)
                    + (podSecs != null ? String.format(Locale.ROOT, "; %.1f s pod span)", podSecs) : ")") : "";
            facts.append(String.format(Locale.ROOT,
                    " Whole-run k6 summary (includes warm-up): %,d HTTP requests%s, p95 %.2f ms%s, failure rate %.2f%%.",
                    summary.httpRequests(), rpsPart, summary.httpDurationMs().p95(), p99Part,
                    summary.k6HttpFailureRate() * 100));
            String text = state + String.format(Locale.ROOT,
                    "\n\nThe k6 whole-run summary includes warm-up. It recorded %,d HTTP requests%s, p95 HTTP duration of %.2f ms%s and a %.2f%% k6 HTTP failure rate. The summary covers %s and cannot by itself replace a validated post-warm-up measurement window.",
                    summary.httpRequests(), rpsPart, summary.httpDurationMs().p95(), p99Part,
                    summary.k6HttpFailureRate() * 100, formatUtcWindow(saved.startedAt(), saved.finishedAt()));
            if (savedVerdict != null && savedVerdict.evaluation() != null) {
                text += "\n\nPersisted measurement-window verdict: " + savedVerdict.evaluation().summary();
            }
            String capture = AssistantRunAnalysis.capturedSummary(savedVerdict);
            if (!capture.isEmpty()) text = capture + "\n\n" + text;
            return new Answer(text, List.of(evidence), facts.toString(), true);
        }
        var window = view.partialHttp();
        String availability = state + " Whole-run evidence: " + label(view.resultState()) + ".";
        if (window != null) {
            facts.append(String.format(Locale.ROOT,
                    " Saved partial HTTP window: %,d requests, %.2f req/s, p95 %.2f ms, error %.2f%%.",
                    window.requestCount(), window.requestsPerSecond(), window.p95LatencyMs(), window.errorRatio() * 100));
            String text = availability + String.format(Locale.ROOT,
                    "\n\nThe saved partial window (%s) recorded %,d HTTP requests, %.2f requests/s, p95 HTTP duration of %.2f ms and a %.2f%% error ratio. This window is a historical sample and cannot establish an SLO verdict.",
                    formatUtcWindow(window.windowFrom(), window.windowUntil()), window.requestCount(), window.requestsPerSecond(), window.p95LatencyMs(), window.errorRatio() * 100);
            return new Answer(text, List.of(evidence), facts.toString(), true);
        }
        return new Answer(availability + " There is insufficient recorded evidence to analyze performance.", List.of(evidence), facts.toString(), false);
    }

    private Answer runAnswer(UUID id, String text, String operator, boolean results) {
        if (id != null) {
            requireOwned(RecordType.RUN, id, operator);
        } else if (LATEST_RUN.matcher(text).find()) {
            id = db.queryForList("SELECT id FROM experiment_run WHERE created_by = ? ORDER BY created_at DESC, id DESC LIMIT 1", UUID.class, operator)
                    .stream().findFirst().orElse(null);
        } else {
            var name = NAMED_RUN.matcher(text);
            if (!name.find()) return clarifyRun();
            String label = name.group(1).strip().replaceAll("^[\"“']|[\"”']$", "");
            var matches = db.queryForList("""
                    SELECT r.id FROM experiment_run r
                    JOIN experiment_input_snapshot s ON s.id = r.snapshot_id
                    WHERE r.created_by = ? AND (? = lower(s.inputs_json::jsonb #>> '{target,name}')
                        OR ? = lower(s.inputs_json::jsonb #>> '{scenario,script,name}'))
                    LIMIT 2
                    """, UUID.class, operator, label.toLowerCase(Locale.ROOT), label.toLowerCase(Locale.ROOT));
            if (matches.size() != 1) return clarifyRun();
            id = matches.getFirst();
        }
        return results ? result(id) : status(id);
    }

    private static Answer clarifyRun() {
        return answer("Which run do you mean? Paste its run link or ID, or ask for your latest run.", false,
                link(Destination.RUNS, "Find a run in Experiments"));
    }

    RunResults.View ownedRunResult(UUID id, String operator) {
        requireOwned(RecordType.RUN, id, operator);
        return results.read(id);
    }

    ExperimentSnapshots.Inputs runInputs(UUID id) {
        UUID snapshot = db.queryForObject("SELECT snapshot_id FROM experiment_run WHERE id = ?", UUID.class, id);
        return snapshots.get(snapshot).inputs();
    }

    ExperimentSnapshots.Inputs snapshotInputs(UUID snapshotId) {
        return snapshots.get(snapshotId).inputs();
    }

    private enum RecordType {
        RUN("experiment_run"), DRAFT("experiment_draft"), SNAPSHOT("experiment_input_snapshot");
        private final String table;
        RecordType(String table) { this.table = table; }
    }

    private void requireOwned(RecordType type, UUID id, String operator) {
        if (db.queryForList("SELECT id FROM " + type.table + " WHERE id = ? AND created_by = ?", UUID.class, id, operator).isEmpty())
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "This record is unavailable in your library.");
    }

    private static Link link(Destination destination, String label) { return new Link(destination, null, null, label); }

    private static Answer answer(String text, boolean offerAdvice, Link... links) {
        return new Answer(text, List.of(links), text, offerAdvice);
    }

    private static String label(String state) { return state.toLowerCase(Locale.ROOT).replace('_', ' '); }

    static String formatUtcWindow(Instant from, Instant until) {
        if (from == null || until == null) {
            return (from == null ? "unknown" : UTC_DATE_TIME.format(from))
                    + " to " + (until == null ? "unknown" : UTC_DATE_TIME.format(until));
        }
        if (from.atOffset(ZoneOffset.UTC).toLocalDate().equals(until.atOffset(ZoneOffset.UTC).toLocalDate())) {
            return UTC_DATE_START.format(from) + "–" + UTC_TIME.format(until);
        }
        return UTC_DATE_TIME.format(from) + " to " + UTC_DATE_TIME.format(until);
    }

    private static boolean matches(String question, String... terms) {
        for (String term : terms) if (question.contains(term)) return true;
        return false;
    }
}
