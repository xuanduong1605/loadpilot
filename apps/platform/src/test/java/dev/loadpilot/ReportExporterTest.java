package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.datatype.jsr310.JavaTimeModule;
import dev.loadpilot.measurements.EndpointResult;
import dev.loadpilot.measurements.SloVerdict;
import dev.loadpilot.reporting.*;
import dev.loadpilot.reporting.ReportModels.ReportDocument;
import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;

class ReportExporterTest {
    private static final ObjectMapper JSON = new ObjectMapper().registerModule(new JavaTimeModule());

    @Test
    void escapesHtmlNeutralizesCsvFormulasAndRedactsSecrets() {
        var doc = new ReportDocument(
                UUID.randomUUID(),
                ReportModels.SCHEMA_VERSION,
                Instant.parse("2026-12-10T15:00:00Z"),
                "admin",
                UUID.randomUUID(),
                UUID.randomUUID(),
                UUID.randomUUID(),
                UUID.randomUUID(),
                "a".repeat(64),
                "=cmd|'/C calc'!A0 <script>alert(1)</script>",
                "staging",
                "shop",
                "catalog",
                "app",
                "+SUM(A1:A2)",
                2,
                "b".repeat(64),
                "SINGLE_RUN",
                "iterations/s",
                20,
                19.8,
                5,
                25,
                "COMPLETED",
                "PASS",
                "RESTORED",
                600L,
                2L,
                24.0,
                23.923456789123,
                125.0,
                0.0033,
                List.of(),
                List.of(new SloVerdict.ConditionResult("LATENCY_P95", "P95 latency", 125.0, 250.0, "<=", "ms",
                        SloVerdict.ConditionStatus.PASS, "prometheus", "ok")),
                List.of("Debug header Bearer eyJhbGciOiJIUzI1NiJ9.supersecret.token should never leak; api_key=AIzaSyDummySecretValue1234567890")
        );

        String html = ReportExporter.toHtml(doc);
        assertThat(html).doesNotContain("<script>alert(1)</script>");
        assertThat(html).contains("&lt;script&gt;alert(1)&lt;/script&gt;");
        assertThat(html).doesNotContain("supersecret");
        assertThat(html).doesNotContain("AIzaSyDummySecretValue");
        assertThat(html).contains("[REDACTED]");
        assertThat(html).contains("Capture: FINAL");
        assertThat(html).contains("Execution: COMPLETED", "23.923").doesNotContain("23.923456789123");
        assertThat(html).contains("SLO Verdict: PASS");
        assertThat(html).contains("Restoration: RESTORED");
        assertThat(html).contains("2026-12-10T15:00:00Z (UTC)");

        String csv = ReportExporter.toCsv(doc);
        assertThat(csv).contains("outcomes,capture_state,FINAL,,FINAL,");
        assertThat(csv).contains("metadata,generated_at_utc,2026-12-10T15:00:00Z,UTC");
        assertThat(csv).contains("'=cmd|'/C calc'!A0");
        assertThat(csv).contains("'+SUM(A1:A2)");
        assertThat(csv).doesNotContain("supersecret");
        assertThat(csv).contains("[REDACTED]");

        String json = ReportExporter.toJson(JSON, doc);
        assertThat(json).doesNotContain("supersecret");
        assertThat(json).contains("[REDACTED]", "23.923456789123");
        assertThat(json).contains("\"sloVerdict\" : \"PASS\"");
        assertThat(json).contains("\"restorationOutcome\" : \"RESTORED\"");

        assertThat(ReportExporter.sanitizeCsvCell("=1+1")).isEqualTo("'=1+1");
        assertThat(ReportExporter.sanitizeCsvCell("+2+2")).isEqualTo("'+2+2");
        assertThat(ReportExporter.sanitizeCsvCell("-3+3")).isEqualTo("'-3+3");
        assertThat(ReportExporter.sanitizeCsvCell("@SUM(A1)")).isEqualTo("'@SUM(A1)");
        assertThat(ReportExporter.sanitizeCsvCell("normal, \"quoted\"")).isEqualTo("\"normal, \"\"quoted\"\"\"");

        assertThat(html).doesNotContain("Results by Request");
        var tree = (com.fasterxml.jackson.databind.node.ObjectNode) JSON.valueToTree(doc);
        tree.set("endpoints", JSON.valueToTree(List.of(new EndpointResult("GET /<b>{id}", 590, 2, 10d, 20d, 30.5, 40d),
                new EndpointResult(EndpointResult.OTHER, 10, 0, null, null, null, null))));
        var named = JSON.convertValue(tree, ReportDocument.class);
        assertThat(ReportExporter.toHtml(named)).contains("Results by Request", "GET /&lt;b&gt;{id}", "30.5", "Other requests").doesNotContain("GET /<b>");
        assertThat(ReportExporter.toCsv(named)).contains("endpoint,GET /<b>{id},590,requests", "endpoint,GET /<b>{id},30.5,p99 ms", "endpoint,Other requests,10,requests");

        String raw = "Basic dXNlcjpwYXNzMTIzNDU= sk-liveSecretKey1234567890 ghp_1234567890abcdefghij1234 xoxb-123456-abcdef Authorization: CustomTokenValue99";
        String redacted = ReportExporter.redactSecrets(raw);
        assertThat(redacted).doesNotContain("dXNlcjpwYXNzMTIzNDU", "sk-liveSecretKey", "ghp_1234567890", "xoxb-123456", "CustomTokenValue99")
                .contains("[REDACTED]");
    }
}
