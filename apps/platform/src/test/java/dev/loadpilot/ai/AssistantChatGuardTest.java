package dev.loadpilot.ai;

import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.assertThat;

class AssistantChatGuardTest {
    @Test void withholdsUnsupportedOptimizationK6ScriptWithCustomOptionsNamedScenariosAndExternalHost() {
        String providerReply = """
                Hypothesis: separating endpoints may lower queueing latency, though this is unverified without matched runs.

                ```javascript
                import http from 'k6/http';
                export const options = {
                  scenarios: {
                    readiness: { executor: 'constant-arrival-rate', rate: 10, exec: 'checkReady' }
                  }
                };
                export function checkReady() {
                  http.get('https://api.example.com/ready');
                }
                ```

                Verify with a matched repeat under the same SLO policy.
                """;
        String sanitized = AssistantChatGuard.sanitize(providerReply);
        assertThat(sanitized)
                .contains("PLATFORM_CONTROLLED_EXPORT")
                .contains("DEFAULT_FUNCTION_REQUIRED")
                .contains("EXTERNAL_HOST_DISALLOWED")
                .contains("Draft with AI")
                .doesNotContain("export const options")
                .doesNotContain("https://api.example.com/ready")
                .contains("Verify with a matched repeat");
    }

    @Test void preservesLocalStubExamplesAndPromqlFreshnessQueries() {
        String stubReply = """
                Use a local stub response when illustrating a fictional check:

                ```javascript
                import { check } from 'k6';
                const res = { status: 200, body: '{"ok":true}' };
                check(res, { 'status is 200': (r) => r.status === 200 });
                ```

                And verify sample freshness with PromQL:

                ```promql
                rate(container_cpu_usage_seconds_total{namespace="shop",container="catalog"}[1m])
                ```
                """;
        assertThat(AssistantChatGuard.sanitize(stubReply)).isEqualTo(stubReply);
    }

    @Test void withholdsMutatingHttpMethodsInScriptBlocks() {
        String reply = """
                ```js
                import http from 'k6/http';
                export default function () {
                  http.post('/orders', JSON.stringify({ id: 1 }));
                }
                ```
                """;
        assertThat(AssistantChatGuard.sanitize(reply))
                .contains("UNSUPPORTED_HTTP_METHOD")
                .doesNotContain("http.post");
    }

    @Test void appendsAggregateMetricGranularityNoteWhenTagPerCheckPercentileIsClaimed() {
        String reply = """
                Unverified hypothesis: tag each GET and HEAD check with `tags: { check: 'ready' }` so platform telemetry can isolate per-check p99 latency.
                """;
        String sanitized = AssistantChatGuard.sanitize(reply);
        assertThat(sanitized)
                .contains("Loadpilot metric granularity note")
                .contains("aggregate HTTP percentiles")
                .contains("single-check endpoint-diagnostic scripts");
    }

    @Test void doesNotAppendMetricNoteWhenReplyAlreadyClarifiesAggregateOnlyTelemetry() {
        String reply = """
                Loadpilot only records aggregate HTTP percentiles (not per-check or tag-grouped percentiles). To isolate p99 per check under the same SLO, run separately approved matched runs rather than relying on k6 request tags.
                """;
        assertThat(AssistantChatGuard.sanitize(reply)).isEqualTo(reply);
    }

    @Test void doesNotDuplicateMetricNoteWhenReplyExplainsAggregatePercentilesAndWhyTagsCannotIsolatePerCheckP99() {
        String reply = """
                There is no saved per-check p99 panel; LoadPilot stores aggregate percentiles across all requests in the window, so adding k6 tags will not separate per-endpoint latency in run reports. Run separate single-check endpoint-diagnostic scripts instead, noting that 3 iterations/s with 1 check sends ~3 req/s rather than ~6 req/s.
                """;
        assertThat(AssistantChatGuard.sanitize(reply)).isEqualTo(reply);
    }
}
