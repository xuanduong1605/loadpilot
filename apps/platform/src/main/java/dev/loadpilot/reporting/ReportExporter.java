package dev.loadpilot.reporting;

import com.fasterxml.jackson.databind.*;
import dev.loadpilot.measurements.SloVerdict;
import dev.loadpilot.reporting.ReportModels.ReportDocument;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.List;
import java.util.regex.Pattern;

/**
 * Pure deterministic exporter for immutable report snapshots in JSON, HTML, and CSV.
 * Enforces strict HTML escaping, CSV formula-injection neutralization, and secret redaction.
 */
public final class ReportExporter {
    private static final Pattern SECRET_PATTERN = Pattern.compile(
            "(?i)(Bearer\\s+[A-Za-z0-9._\\-+/=]{8,}"
                    + "|Basic\\s+[A-Za-z0-9+/=]{8,}"
                    + "|Authorization\\s*:\\s*[^\\r\\n,;\"']{6,}"
                    + "|-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z ]*PRIVATE KEY-----"
                    + "|AIza[0-9A-Za-z\\-_]{20,}"
                    + "|sk-[A-Za-z0-9_\\-]{16,}"
                    + "|gh[pousr]_[A-Za-z0-9]{20,}"
                    + "|xox[baprs]-[A-Za-z0-9\\-]{10,}"
                    + "|(?:password|token|api[_-]?key|secret)\\s*[:=]\\s*[^\\s,;\"']{4,})");

    private ReportExporter() {}

    public static String redactSecrets(String raw) {
        if (raw == null || raw.isEmpty()) return raw == null ? "" : raw;
        return SECRET_PATTERN.matcher(raw).replaceAll("[REDACTED]");
    }

    public static String escapeHtml(String raw) {
        String safe = redactSecrets(raw);
        StringBuilder out = new StringBuilder(safe.length() + 16);
        for (int i = 0; i < safe.length(); i++) {
            char c = safe.charAt(i);
            switch (c) {
                case '&' -> out.append("&amp;");
                case '<' -> out.append("&lt;");
                case '>' -> out.append("&gt;");
                case '"' -> out.append("&quot;");
                case '\'' -> out.append("&#39;");
                default -> out.append(c);
            }
        }
        return out.toString();
    }

    /** Neutralizes spreadsheet formula injection (=, +, -, @, tab, CR) and applies RFC 4180 quoting. */
    public static String sanitizeCsvCell(String raw) {
        String safe = redactSecrets(raw);
        if (!safe.isEmpty()) {
            char first = safe.charAt(0);
            if (first == '=' || first == '+' || first == '-' || first == '@' || first == '\t' || first == '\r') {
                safe = "'" + safe;
            }
        }
        boolean needsQuotes = safe.contains(",") || safe.contains("\"") || safe.contains("\n") || safe.contains("\r");
        if (!needsQuotes) return safe;
        return "\"" + safe.replace("\"", "\"\"") + "\"";
    }

    public static String toJson(ObjectMapper mapper, ReportDocument doc) {
        try {
            ObjectMapper canonical = mapper.copy()
                    .setConfig(mapper.getSerializationConfig().with(MapperFeature.SORT_PROPERTIES_ALPHABETICALLY))
                    .enable(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS)
                    .enable(SerializationFeature.INDENT_OUTPUT);
            return redactSecrets(canonical.writeValueAsString(doc));
        } catch (Exception e) {
            throw new IllegalStateException("Cannot serialize report JSON.", e);
        }
    }

    public static String captureState(ReportDocument doc) {
        if (doc == null) return "INTERIM";
        boolean terminal = "COMPLETED".equals(doc.executionStatus())
                || "FAILED".equals(doc.executionStatus())
                || "CANCELLED".equals(doc.executionStatus());
        return terminal && !"EVALUATING".equals(doc.sloVerdict()) ? "FINAL" : "INTERIM";
    }

    public static String toCsv(ReportDocument doc) {
        StringBuilder sb = new StringBuilder();
        sb.append("section,field,value,unit,status,detail\n");
        row(sb, "metadata", "report_id", str(doc.reportId()), "", "", "");
        row(sb, "metadata", "generated_at_utc", str(doc.generatedAt()), "UTC", "", "");
        row(sb, "metadata", "schema_version", doc.schemaVersion(), "", "", "");
        row(sb, "metadata", "run_id", str(doc.runId()), "", "", "");
        row(sb, "metadata", "snapshot_sha256", doc.snapshotSha256(), "", "", "");
        row(sb, "target", "name", doc.targetName(), "", "", doc.environment());
        row(sb, "target", "workload", doc.namespace() + "/" + doc.deployment() + ":" + doc.container(), "", "", "");
        row(sb, "script", "name_version", doc.scriptName() + " v" + doc.scriptVersion(), "", "", doc.scriptSha256());
        row(sb, "outcomes", "capture_state", captureState(doc), "", captureState(doc), "");
        row(sb, "outcomes", "execution_status", doc.executionStatus(), "", doc.executionStatus(), "");
        row(sb, "outcomes", "slo_verdict", doc.sloVerdict(), "", doc.sloVerdict(), "");
        row(sb, "outcomes", "restoration_outcome", doc.restorationOutcome(), "", doc.restorationOutcome(), "");
        row(sb, "load", "requested_rate", num(doc.requestedLoadRate()), doc.loadUnit(), "", "");
        row(sb, "load", "achieved_rate", num(doc.achievedLoadRate()), doc.loadUnit(), "", "");
        row(sb, "metrics", "measurement_scope", str(doc.measurementScope()), "", "", "");
        row(sb, "metrics", "total_requests", num(doc.totalRequests()), "count", "", "");
        row(sb, "metrics", "failed_requests", num(doc.failedRequests()), "count", "", "");
        row(sb, "metrics", "total_throughput_rps", num(doc.totalThroughputRps()), "req/s", "", "");
        row(sb, "metrics", "successful_throughput_rps", num(doc.successfulThroughputRps()), "req/s", "", "");
        row(sb, "metrics", "p90_latency_ms", num(doc.p90LatencyMs()), "ms", "", "");
        row(sb, "metrics", "p95_latency_ms", num(doc.p95LatencyMs()), "ms", "", "");
        row(sb, "metrics", "p99_latency_ms", num(doc.p99LatencyMs()), "ms", "", "");
        row(sb, "metrics", "error_ratio", num(doc.errorRatio()), "ratio", "", "");
        row(sb, "metrics", "iterations", num(doc.iterations()), "count", "", "");
        row(sb, "metrics", "dropped_iterations", num(doc.droppedIterations()), "count", "", "");
        row(sb, "metrics", "checks_passed", num(doc.checksPassed()), "count", "", "");
        row(sb, "metrics", "checks_failed", num(doc.checksFailed()), "count", "", "");
        var generator = doc.generatorHealth();
        if (generator != null) {
            row(sb, "generator", "health", generator.state().name(), "", generator.state().name(), str(generator.reason()));
            row(sb, "generator", "peak_cpu_ratio", num(generator.cpuRatio()), "ratio", "", "");
            row(sb, "generator", "peak_memory_ratio", num(generator.memoryRatio()), "ratio", "", "");
            row(sb, "generator", "readings", num(generator.readings()), "count", "", "");
            row(sb, "generator", "peak_allocated_vus", num(generator.peakAllocatedVUs()), "count", "", "");
            row(sb, "generator", "vu_limit_reached", str(generator.vuLimitReached()), "", "", "");
        }
        if (doc.endpoints() != null) {
            for (var e : doc.endpoints()) {
                row(sb, "endpoint", e.name(), num(e.requests()), "requests", "", "");
                row(sb, "endpoint", e.name(), num(e.failed()), "failed requests", "", "");
                row(sb, "endpoint", e.name(), num(e.p50LatencyMs()), "p50 ms", "", "");
                row(sb, "endpoint", e.name(), num(e.p95LatencyMs()), "p95 ms", "", "");
                row(sb, "endpoint", e.name(), num(e.p99LatencyMs()), "p99 ms", "", "");
                row(sb, "endpoint", e.name(), num(e.maximumLatencyMs()), "max ms", "", "");
            }
        }
        if (doc.conditions() != null) {
            for (SloVerdict.ConditionResult c : doc.conditions()) {
                row(sb, "slo_condition", c.metric(), num(c.actualValue()), c.unit(), c.status().name(),
                        c.operator() + " " + c.thresholdValue() + " (" + c.source() + ")");
            }
        }
        if (doc.limitations() != null) {
            for (int i = 0; i < doc.limitations().size(); i++) {
                row(sb, "limitation", "limitation_" + (i + 1), doc.limitations().get(i), "", "", "");
            }
        }
        return sb.toString();
    }

    public static String toHtml(ReportDocument doc) {
        StringBuilder sb = new StringBuilder();
        sb.append("<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"UTF-8\">");
        sb.append("<title>Loadpilot Report — ").append(escapeHtml(doc.targetName())).append("</title>");
        sb.append("<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:960px;margin:24px auto;padding:0 16px;color:#0f172a;line-height:1.5}");
        sb.append("h1,h2{margin:0 0 8px}section{border:1px solid #cbd5e1;border-radius:8px;padding:16px;margin:16px 0}");
        sb.append("table{width:100%;border-collapse:collapse;font-size:14px}th,td{padding:8px;text-align:left;border-bottom:1px solid #e2e8f0}");
        sb.append("code{font-family:ui-monospace,monospace;font-size:12px}.badges{display:flex;gap:12px;flex-wrap:wrap;margin:8px 0}");
        sb.append(".badge{padding:4px 10px;border-radius:999px;background:#f1f5f9;font-size:13px;font-weight:600}</style></head><body>");
        sb.append("<h1>Loadpilot Immutable Experiment Report</h1>");
        sb.append("<p>Generated ").append(escapeHtml(str(doc.generatedAt()))).append(" (UTC) by ").append(escapeHtml(doc.generatedBy())).append("</p>");
        sb.append("<div class=\"badges\">");
        sb.append("<span class=\"badge\">Capture: ").append(escapeHtml(captureState(doc))).append("</span>");
        sb.append("<span class=\"badge\">Execution: ").append(escapeHtml(doc.executionStatus())).append("</span>");
        sb.append("<span class=\"badge\">SLO Verdict: ").append(escapeHtml(doc.sloVerdict())).append("</span>");
        sb.append("<span class=\"badge\">Restoration: ").append(escapeHtml(doc.restorationOutcome())).append("</span>");
        sb.append("</div>");

        sb.append("<section><h2>Scope &amp; Immutable Provenance</h2><table><tbody>");
        htmlRow(sb, "Target", doc.targetName() + " (" + doc.environment() + ")");
        htmlRow(sb, "Workload", doc.namespace() + " / " + doc.deployment() + " / " + doc.container());
        htmlRow(sb, "Script", doc.scriptName() + " v" + doc.scriptVersion() + " (" + doc.scriptSha256() + ")");
        htmlRow(sb, "Run / Snapshot", str(doc.runId()) + " / " + doc.snapshotSha256());
        htmlRow(sb, "Load (Requested / Achieved)", display(doc.requestedLoadRate()) + " / " + display(doc.achievedLoadRate()) + " " + doc.loadUnit());
        htmlRow(sb, "Window", "Warm-up " + doc.warmupSeconds() + " s · Measurement " + doc.measurementSeconds() + " s");
        sb.append("</tbody></table></section>");

        sb.append("<section><h2>Measured Metrics</h2><table><tbody>");
        htmlRow(sb, "Evidence Scope", doc.measurementScope() != null ? doc.measurementScope() : "Unavailable");
        htmlRow(sb, "Total / Failed Requests", display(doc.totalRequests()) + " / " + display(doc.failedRequests()));
        htmlRow(sb, "Total / Successful Throughput", display(doc.totalThroughputRps()) + " / " + display(doc.successfulThroughputRps()) + " req/s");
        htmlRow(sb, "p90 / p95 / p99 Latency", display(doc.p90LatencyMs()) + " / " + display(doc.p95LatencyMs()) + " / " + display(doc.p99LatencyMs()) + " ms");
        htmlRow(sb, "Error Ratio", display(doc.errorRatio()));
        htmlRow(sb, "Iterations / Dropped", display(doc.iterations()) + " / " + display(doc.droppedIterations()));
        htmlRow(sb, "Fixture Checks (Passed / Failed)", display(doc.checksPassed()) + " / " + display(doc.checksFailed()));
        var generator = doc.generatorHealth();
        htmlRow(sb, "Load Generator Health", generator == null ? "Not measured" : generator.state().name() + " — " + str(generator.reason())
                + (Boolean.TRUE.equals(generator.vuLimitReached()) ? " Virtual user limit reached." : ""));
        sb.append("</tbody></table></section>");

        if (doc.endpoints() != null) {
            sb.append("<section><h2>Results by Request</h2><table><thead><tr><th>Request</th><th>Requests</th><th>Failed</th><th>p50 ms</th><th>p95 ms</th><th>p99 ms</th><th>Max ms</th></tr></thead><tbody>");
            for (var e : doc.endpoints()) {
                sb.append("<tr>");
                for (Object cell : new Object[]{e.name(), e.requests(), e.failed(), display(e.p50LatencyMs()), display(e.p95LatencyMs()), display(e.p99LatencyMs()), display(e.maximumLatencyMs())})
                    sb.append("<td>").append(escapeHtml(String.valueOf(cell))).append("</td>");
                sb.append("</tr>");
            }
            sb.append("</tbody></table></section>");
        }

        if (doc.conditions() != null && !doc.conditions().isEmpty()) {
            sb.append("<section><h2>SLO Conditions</h2><table><thead><tr><th>Condition</th><th>Observed</th><th>Threshold</th><th>Source</th><th>Status</th></tr></thead><tbody>");
            for (var c : doc.conditions()) {
                sb.append("<tr><td>").append(escapeHtml(c.label())).append("</td><td>")
                        .append(escapeHtml(c.actualValue() == null ? "Unavailable" : display(c.actualValue()) + " " + c.unit()))
                        .append("</td><td>").append(escapeHtml(c.operator() + " " + display(c.thresholdValue()) + " " + c.unit()))
                        .append("</td><td>").append(escapeHtml(c.source()))
                        .append("</td><td>").append(escapeHtml(c.status().name())).append(c.reason() == null ? "" : " — " + escapeHtml(c.reason())).append("</td></tr>");
            }
            sb.append("</tbody></table></section>");
        }

        List<String> notes = doc.limitations() == null ? List.of() : doc.limitations();
        if (!notes.isEmpty()) {
            sb.append("<section><h2>Limitations &amp; Caveats</h2><ul>");
            for (String note : notes) {
                sb.append("<li>").append(escapeHtml(note)).append("</li>");
            }
            sb.append("</ul></section>");
        }
        sb.append("</body></html>");
        return sb.toString();
    }

    private static void row(StringBuilder sb, String... cells) {
        for (int i = 0; i < cells.length; i++) {
            if (i > 0) sb.append(',');
            sb.append(sanitizeCsvCell(cells[i]));
        }
        sb.append('\n');
    }

    private static void htmlRow(StringBuilder sb, String label, String value) {
        sb.append("<tr><th>").append(escapeHtml(label)).append("</th><td>").append(escapeHtml(value)).append("</td></tr>");
    }

    private static String str(Object o) { return o == null ? "" : o.toString(); }

    private static String display(Number value) {
        if (!(value instanceof Double d) || !Double.isFinite(d)) return num(value);
        if (d != 0 && Math.abs(d) < 0.001) return d.toString();
        return BigDecimal.valueOf(d).setScale(3, RoundingMode.HALF_UP).stripTrailingZeros().toPlainString();
    }

    private static String num(Number n) { return n == null ? "N/A" : n.toString(); }
}
