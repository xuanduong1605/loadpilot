package dev.loadpilot.ai;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * Deterministic post-check for chat suggestions so general AI optimization replies never surface
 * unsupported k6 lifecycle/options code, missing default functions, non-read-only HTTP calls, or
 * invented external hostnames as runnable LoadPilot scripts.
 */
final class AssistantChatGuard {
    private static final Pattern FENCED_BLOCK = Pattern.compile("```([^\\r\\n`]*)\\r?\\n([\\s\\S]*?)```");
    private static final Pattern SCRIPT_SIGNAL = Pattern.compile(
            "(?i)(?:from\\s+['\"]k6(?:/[^'\"]+)?['\"]|\\bexport\\s+(?:default\\s+)?(?:const|let|var|function)\\b|\\bhttp\\.(?:get|head|post|put|del|delete|patch|request|batch)\\s*\\()");
    private static final Pattern PLATFORM_CONTROLLED_EXPORT = Pattern.compile(
            "(?i)(?:\\bexport\\s+(?:const|let|var)\\s+options\\b|\\bexport\\s+(?:async\\s+)?function\\s+(?:setup|teardown|handleSummary)\\b|(?:\\bscenarios\\s*:[\\s\\S]{0,400}\\bexec\\s*:))");
    private static final Pattern DEFAULT_FUNCTION = Pattern.compile(
            "(?i)\\bexport\\s+default\\s+(?:async\\s+)?function\\b");
    private static final Pattern EXTERNAL_URL = Pattern.compile("(?i)https?://[^\\s'\"`)]+");
    private static final Pattern UNSUPPORTED_HTTP_METHOD = Pattern.compile(
            "(?i)(?:\\bhttp\\.(?:post|put|del|delete|patch|batch)\\s*\\(|\\bmethod\\s*:\\s*['\"](?:POST|PUT|DELETE|PATCH)['\"])");
    private static final Pattern TAG_METRIC_CLAIM = Pattern.compile(
            "(?i)\\b(?:tags?|tagging|tagged|custom\\s+trend)\\b");
    private static final Pattern PER_CHECK_PERCENTILE_CLAIM = Pattern.compile(
            "(?i)(?:\\b(?:per[-\\s](?:check|endpoint|request|url)|individual|separate|isolat\\w*|break\\s*down|breakdown|group\\w*)\\b[\\s\\S]{0,80}\\b(?:p90|p95|p99|percentiles?|latenc(?:y|ies))\\b"
            + "|\\b(?:p90|p95|p99|percentiles?)\\b[\\s\\S]{0,60}\\b(?:per[-\\s](?:check|endpoint|request|url)|by\\s+tag|from\\s+tags?)\\b)");
    private static final Pattern AGGREGATE_ONLY_ACKNOWLEDGED = Pattern.compile(
            "(?i)(?:aggregate[-\\s]only"
            + "|only\\s+(?:record|expose|show|provide|report|store)s?\\s+aggregate"
            + "|aggregate(?:[-\\s]+(?:http|latency|request))?\\s+(?:percentiles?|metrics?)"
            + "|(?:does\\s+not|doesn't|do\\s+not|don't|cannot|can't|will\\s+not|won't|no|not)\\s+(?:[a-z]+\\s+){0,3}(?:per[-\\s](?:check|endpoint|operation|request|tag)|tag[-\\s]grouped|by\\s+tag)"
            + "|loadpilot\\s+metric\\s+granularity\\s+note)");
    private static final String AGGREGATE_METRIC_NOTE =
            "\n\n> **Loadpilot metric granularity note:** Loadpilot run views, SLO verdicts, and reports record aggregate HTTP percentiles (overall p90/p95/p99) across the measurement window—not per-check or tag-grouped percentiles. Requests with a literal `name` tag are also listed separately on the run page and in reports; other tags give no breakdown. Keep the same SLO and approved script by default; to diagnose an individual check, run separately approved single-check endpoint-diagnostic scripts (noting any `iterations/s` vs. `requests/s` difference) or inspect a verified external telemetry or trace source.";
    private static final List<String> NON_SCRIPT_LANGUAGES = List.of("promql", "yaml", "yml", "json", "bash", "sh", "shell", "sql", "csv", "html", "xml", "text", "txt");

    private AssistantChatGuard() {}

    static String sanitize(String suggestion) {
        if (suggestion == null || suggestion.isBlank()) return suggestion;
        String result = suggestion;
        if (suggestion.contains("```")) {
            var matcher = FENCED_BLOCK.matcher(suggestion);
            var out = new StringBuilder(suggestion.length());
            int last = 0;
            boolean modified = false;
            while (matcher.find()) {
                String lang = matcher.group(1).strip().toLowerCase(Locale.ROOT);
                String code = matcher.group(2);
                List<String> violations = violations(lang, code);
                if (!violations.isEmpty()) {
                    out.append(suggestion, last, matcher.start());
                    out.append("> **Unvalidated k6 example withheld** (`")
                            .append(String.join("`, `", violations))
                            .append("`): LoadPilot scripts must export `export default function ()` using approved read-only `GET`/`HEAD` checks against a registered service; load, stages, VUs, warm-up, and thresholds are platform-controlled experiment settings. Use **Draft with AI** in the Script editor to generate a validated script, and treat optimization ideas as unverified hypotheses until confirmed by matched measured runs.");
                    last = matcher.end();
                    modified = true;
                }
            }
            if (modified) {
                out.append(suggestion, last, suggestion.length());
                result = out.toString().strip();
            }
        }
        if (TAG_METRIC_CLAIM.matcher(result).find()
                && PER_CHECK_PERCENTILE_CLAIM.matcher(result).find()
                && !AGGREGATE_ONLY_ACKNOWLEDGED.matcher(result).find()) {
            result = result.strip() + AGGREGATE_METRIC_NOTE;
        }
        return result;
    }

    private static final Pattern HTTP_OR_EXPORT = Pattern.compile(
            "(?i)(?:from\\s+['\"]k6/http['\"]|\\bexport\\s+(?:const|let|var|(?:async\\s+)?function)\\b|\\bhttp\\.(?:get|head|post|put|del|delete|patch|request|batch)\\s*\\()");

    static List<String> violations(String language, String code) {
        if (code == null || code.isBlank()) return List.of();
        boolean nonScriptLang = !language.isEmpty() && NON_SCRIPT_LANGUAGES.contains(language);
        boolean looksLikeScript = SCRIPT_SIGNAL.matcher(code).find();
        if (nonScriptLang && !looksLikeScript) return List.of();
        if (!looksLikeScript) return List.of();

        var found = new LinkedHashSet<String>();
        if (PLATFORM_CONTROLLED_EXPORT.matcher(code).find()) found.add("PLATFORM_CONTROLLED_EXPORT");
        if (HTTP_OR_EXPORT.matcher(code).find() && !DEFAULT_FUNCTION.matcher(code).find()) found.add("DEFAULT_FUNCTION_REQUIRED");
        if (EXTERNAL_URL.matcher(code).find()) found.add("EXTERNAL_HOST_DISALLOWED");
        if (UNSUPPORTED_HTTP_METHOD.matcher(code).find()) found.add("UNSUPPORTED_HTTP_METHOD");
        return new ArrayList<>(found);
    }
}
