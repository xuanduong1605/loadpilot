package dev.loadpilot.ai;

import dev.loadpilot.ai.AssistantApi.Destination;
import dev.loadpilot.ai.AssistantApi.Link;
import dev.loadpilot.ai.AssistantApi.Task;
import dev.loadpilot.experiments.ExperimentDrafts;
import dev.loadpilot.experiments.ExperimentLibrary;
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
import java.util.Map;
import java.util.UUID;
import java.util.function.Supplier;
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
            case REPORT -> answer("This reply uses the attached report. Its measurements and SLO verdict are shown in this thread.", true);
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
            return answer("Write the script in the script editor, check it, then save and approve it. A script needs `export default function ()` with GET or HEAD requests. Set the load, stages, warm-up and SLO in the experiment, because the script cannot change them.", true,
                    link(Destination.SCRIPT_EDITOR, "Open script editor"));
        if (matches(question, "optimiz", "faster", "improve throughput", "reduce latency", "tune k6", "multi-endpoint",
                "per-check", "per check", "per-endpoint", "per endpoint", "by endpoint", "by check",
                "isolate", "diagnos", "bottleneck", "tag ", "tags", "tagged", "tagging", "improve p99", "improve p95", "improve p90")
                && matches(question, "k6", "script", "scenario", "load", "p99", "p95", "p90", "latency", "percentile", "check", "endpoint", "slo", "throughput"))
            return answer("Keep the same SLO and script, and set the load in the experiment instead of `export const options`. Loadpilot reports p90, p95 and p99 for all requests together. Requests with a fixed `name` tag are also listed separately on the run page and in reports. Other tags and checks give no breakdown. To test one endpoint, approve a separate script that calls only that endpoint. At the same iter/s it sends fewer req/s than a script with several requests. An idea is only confirmed when two runs with the same load show the difference.", true,
                    link(Destination.SCRIPT_EDITOR, "Open script editor"), link(Destination.SETUP, "New experiment"));
        if (matches(question, "approv", "validation", "validate", "hash"))
            return answer("Save the script, choose Check, then approve it. Approval covers only that version, so check and approve the script again after each change.", false, link(Destination.SCRIPTS, "Open scripts"));
        if (matches(question, "unevaluated", "whole-run summary", "partial window", "partial evidence", "insufficient data"))
            return answer("A completed run can still have no SLO verdict. The whole-run results include warm-up, and a partial sample covers only part of the run. The SLO is checked only on complete measurements after warm-up. Open the run to see what was measured.", false,
                    link(Destination.RUNS, "Choose a run"));
        if (matches(question, "warm-up", "warmup", "measurement window"))
            return answer("The total duration includes warm-up, and measuring starts after it. A load search measures all of the time after warm-up. For a ramp or spike, measure only while the load holds at its highest level.", false,
                    link(Destination.SETUP, "New experiment"));
        if (matches(question, "iterations/s", "iterations per second", "requests per second", "requests/s", "requested load", "achieved load"))
            return answer("Load is set in iterations per second (iter/s). One iteration runs the script once and can send several requests, so req/s can be higher. The run page shows the requested and the achieved load.", false,
                    link(Destination.SETUP, "New experiment"), link(Destination.RUNS, "Choose a run"));
        if (matches(question, "run budget", "time budget", "run limits", "repetitions", "generator resources"))
            return answer("Max runs and the total time budget must cover every repetition of a load, including start, warm-up, stop and retries. The worker CPU and memory limits apply to the worker that sends the load, not to your service.", false,
                    link(Destination.SETUP, "New experiment"));
        if (matches(question, "finalized inputs", "input snapshot", "saved input"))
            return answer("A snapshot keeps the exact settings and script of a run. To change them, edit the draft and create a new snapshot. Earlier runs keep their original settings.", false,
                    link(Destination.SETUP, "New experiment"), link(Destination.INPUTS, "View snapshots"));
        if (matches(question, "connect", "register", "system", "target", "grafana"))
            return answer("Connect your cluster in Projects, then add your service. Open the service and choose Connection details to see which connection needs attention.", false, link(Destination.SYSTEMS, "View services"));
        if (matches(question, "percentile", "p95", "p99", "slo", "verdict"))
            return answer("A p95 latency of 200 ms means that about 95% of requests took 200 ms or less. The SLO sets limits for latency and errors, and is checked on the measurements after warm-up.", false, link(Destination.RUNS, "View runs"), link(Destination.SETUP, "New experiment"));
        if (matches(question, "stop", "cancel"))
            return answer("Open the run, choose Stop run and confirm. Results collected so far are kept.", false, link(Destination.RUNS, "Choose a run"));
        return answer("Ask about setup, a script or a run result. You can paste the ID of a run or draft.", true,
                link(Destination.SCRIPTS, "Open scripts"), link(Destination.RUNS, "View runs"));
    }

    private Answer script(UUID id) {
        if (id == null) return answer("Describe what the script should request and check. Then open the script editor to change, save, check and approve it.", true,
                link(Destination.SCRIPTS, "Choose a saved script"), link(Destination.SCRIPT_EDITOR, "Open a new script"));
        var saved = scripts.latest(id);
        return answer("Open version %d of the script, change it and save. Then check and approve the new version.".formatted(saved.version()), true,
                new Link(Destination.SCRIPT_EDITOR, id, saved.version(), "Open script version " + saved.version()));
    }

    private Answer edit(UUID id, String operator) {
        if (id == null) return answer("Choose a draft to change its load, SLO, script or limits. Save it, then create a new snapshot.", true,
                link(Destination.RUNS, "Find a saved draft"), link(Destination.SETUP, "New experiment"));
        requireOwned(RecordType.DRAFT, id, operator);
        var draft = drafts.get(id);
        var settings = draft.settings();
        String review = "Open the draft (revision %d) and make the changes. Save it, then create a new snapshot.".formatted(draft.revision());
        String facts = String.format(Locale.ROOT, "Draft revision %d. Load: %d–%d iter/s. Total duration: %d s, including %d s of warm-up.",
                draft.revision(), settings.minimumRate(), settings.maximumRate(), settings.durationSeconds(), settings.warmupSeconds());
        return new Answer(review, List.of(new Link(Destination.SETUP, id, null, "Edit saved draft")), facts, true);
    }

    private Answer start(UUID id, String operator) {
        String steps = "Open the snapshot, approve the load test and choose Start experiment. Loadpilot checks the worker first. The Assistant cannot start a run.";
        if (id == null) return answer(steps, false, link(Destination.INPUTS, "View snapshots"));
        requireOwned(RecordType.SNAPSHOT, id, operator);
        var snapshot = snapshots.get(id);
        return answer(steps + " This snapshot was made from draft revision " + snapshot.inputs().draftRevision() + ".", false,
                new Link(Destination.INPUT_REVIEW, id, null, "View snapshot"));
    }

    private Answer status(UUID id) {
        if (id == null) return answer("There are no runs yet.", false, link(Destination.RUNS, "View runs"));
        var run = runs.get(id);
        String worker = run.workerState() == null ? "not known yet" : label(run.workerState());
        return answer("Run status is %s. Worker state: %s. SLO verdict: %s.".formatted(label(run.status().name()), worker, label(run.verdict())), false,
                new Link(Destination.RUN_MONITOR, id, null, "Open run"), link(Destination.RUNS, "Choose another run"));
    }

    private Answer result(UUID id) {
        if (id == null) return answer("There are no runs to analyze yet.", false, link(Destination.RUNS, "View runs"));
        var view = results.read(id);
        var savedVerdict = measurements == null ? null : measurements.find(id);
        ExperimentSnapshots.Inputs runInputs = null;
        try { runInputs = runInputs(id); } catch (RuntimeException unavailable) { runInputs = null; }
        var evidence = new Link(Destination.RUN_EVIDENCE, id, null, "Open run");
        String state = "Run status: %s. SLO verdict: %s.".formatted(label(view.status()), label(view.verdict()));
        if ("EVALUATING".equals(view.verdict()) && savedVerdict == null) {
            return new Answer("The worker is finished. Loadpilot is still collecting the measurements, so the SLO verdict is not ready yet.",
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
        return new Answer(availability + " There are not enough saved results to analyze.", List.of(evidence), facts.toString(), false);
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

    Map<UUID, Supplier<ExperimentSnapshots.Inputs>> inputsFor(List<ExperimentLibrary.ComparisonCandidate> runs) {
        return snapshots.inputsById(runs.stream().map(ExperimentLibrary.ComparisonCandidate::snapshotId).toList());
    }

    Map<UUID, Supplier<RunResults.Saved>> resultsFor(List<ExperimentLibrary.ComparisonCandidate> runs) {
        return results.savedByRun(runs.stream().map(run -> run.entry().id()).toList());
    }

    private enum RecordType {
        RUN("experiment_run"), DRAFT("experiment_draft"), SNAPSHOT("experiment_input_snapshot");
        private final String table;
        RecordType(String table) { this.table = table; }
    }

    private void requireOwned(RecordType type, UUID id, String operator) {
        if (db.queryForList("SELECT id FROM " + type.table + " WHERE id = ? AND created_by = ?", UUID.class, id, operator).isEmpty())
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "This record does not exist or belongs to another user.");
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
