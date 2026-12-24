package dev.loadpilot.ai;

import com.fasterxml.jackson.databind.JsonNode;
import dev.loadpilot.ai.AssistantApi.*;
import dev.loadpilot.ai.AssistantProvider.Issue;
import dev.loadpilot.ai.AssistantProvider.ProviderFailure;
import io.micrometer.core.instrument.MeterRegistry;
import jakarta.annotation.PreDestroy;
import java.util.List;
import java.util.Objects;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;

@Component
class AssistantSuggestions {
    private static final Logger LOG = LoggerFactory.getLogger(AssistantSuggestions.class);
    private static final int OUTPUT_LIMIT = 8000;
    private static final int WAIT_HEADROOM_SECONDS = 2;
    private static final Pattern SENSITIVE = Pattern.compile(
            "(?i)-----BEGIN [^-\\r\\n]{0,48}PRIVATE KEY-----|\\b(?:bearer|basic)\\s+[a-z0-9+/=_.-]{8,}"
            + "|\\b(?:[a-z0-9]+_)*(?:password|passwd|token|secret|api[_ -]?key)[\"']?\\s*[:=]"
            + "|\\bsk-[a-z0-9_-]{12,}|\\bAIza[a-z0-9_-]{35}(?![a-z0-9_-])|https?://[^\\s/]+@");
    private final AssistantProvider provider;
    private final String geminiKey;
    private final MeterRegistry metrics;
    private final int waitTimeoutSeconds;
    private final ConcurrentMap<Job, Flight> inFlight = new ConcurrentHashMap<>();
    private final Semaphore slots = new Semaphore(2);
    private final ThreadPoolExecutor calls = createExecutor();

    private static ThreadPoolExecutor createExecutor() {
        var executor = new ThreadPoolExecutor(2, 2, 30, TimeUnit.SECONDS,
                new ArrayBlockingQueue<>(2), Thread.ofVirtual().name("assistant-provider-", 0).factory(),
                new ThreadPoolExecutor.AbortPolicy());
        executor.allowCoreThreadTimeOut(true);
        return executor;
    }

    AssistantSuggestions(ObjectProvider<AssistantProvider> providers, String geminiKey, MeterRegistry metrics) {
        this(providers, geminiKey, "", metrics);
    }

    @Autowired
    AssistantSuggestions(ObjectProvider<AssistantProvider> providers, @Value("${GEMINI_API_KEY:}") String geminiKey,
                         @Value("${GEMINI_TIMEOUT_SECONDS:}") String geminiTimeoutSeconds, MeterRegistry metrics) {
        provider = providers.getIfUnique();
        this.geminiKey = geminiKey.strip();
        this.metrics = metrics;
        this.waitTimeoutSeconds = GeminiAssistantConfiguration.parseTimeoutSeconds(geminiTimeoutSeconds) + WAIT_HEADROOM_SECONDS;
    }

    private record Job(String operation, String operator, Object input) {}

    private final class Flight extends FutureTask<Result> {
        private final Job job;
        private final AtomicBoolean permitReleased;
        private volatile Issue cancellation = Issue.BUSY;

        Flight(Job job, Callable<String> task, AtomicBoolean permitReleased) {
            super(() -> {
                try {
                    return perform(job.operation(), task);
                } finally {
                    if (permitReleased.compareAndSet(false, true)) slots.release();
                }
            });
            this.job = job;
            this.permitReleased = permitReleased;
        }

        void releasePermit() {
            if (permitReleased.compareAndSet(false, true)) slots.release();
        }

        @Override protected void done() { inFlight.remove(job, this); }

        void timeOut() {
            cancellation = Issue.TIMEOUT;
            cancel(true);
        }
    }

    record Result(String text, Issue issue) {
        static Result failed(Issue issue) { return new Result(null, issue); }

        String require(String recovery) {
            if (issue == null) return text;
            var status = switch (issue) {
                case BUSY -> HttpStatus.TOO_MANY_REQUESTS;
                case TIMEOUT -> HttpStatus.GATEWAY_TIMEOUT;
                case TOKEN_LIMIT, REQUEST_REJECTED, INVALID_RESPONSE -> HttpStatus.BAD_GATEWAY;
                case UNAVAILABLE -> HttpStatus.SERVICE_UNAVAILABLE;
            };
            var message = switch (issue) {
                case BUSY -> "The AI assistant is handling too many requests.";
                case TIMEOUT -> "The AI assistant took too long to reply.";
                case TOKEN_LIMIT -> "The AI assistant reached its response limit before finishing.";
                case REQUEST_REJECTED -> "The AI assistant rejected the request.";
                case INVALID_RESPONSE -> "The AI assistant returned an unusable response.";
                case UNAVAILABLE -> "The AI assistant is currently unavailable.";
            };
            throw new ResponseStatusException(status, message + " " + recovery);
        }
    }

    boolean available() { return provider != null; }

    void recordReply(String operation, ResponseSource source, Issue issue) {
        metrics.counter("loadpilot.assistant.reply",
                "operation", operation,
                "source", source.name(),
                "issue", issue == null ? "NONE" : issue.name()).increment();
    }

    boolean containsCredentials(String text) {
        return SENSITIVE.matcher(text).find() || (!geminiKey.isEmpty() && text.contains(geminiKey));
    }

    Result suggest(String operator, Message message, AssistantGuide.Answer guidance, List<Turn> recent, JsonNode report) {
        if (!guidance.offerAdvice()) return new Result(null, null);
        // Existing installations without a provider still offer the built-in chat guidance.
        if (provider == null && report == null) return new Result(null, null);
        var context = recent.stream()
                .filter(turn -> (turn.task() == message.task() || (message.task() == Task.ASK && message.recordId() == null))
                        && Objects.equals(turn.recordId(), message.recordId())
                        && !containsCredentials(turn.text())
                        && turn.reply().suggestion() != null && !containsCredentials(turn.reply().suggestion()))
                .map(turn -> new AssistantProvider.Exchange(turn.text(), turn.reply().suggestion()))
                .toList();
        var request = new AssistantProvider.Request(message.task(), message.text(), guidance.facts(), context, report);
        var raw = call(new Job("chat", operator, request), () -> provider.advise(request));
        if (raw.issue() != null || raw.text() == null) return raw;
        return new Result(AssistantChatGuard.sanitize(raw.text()), null);
    }

    Result proposeSettings(String operator, String goal, JsonNode schema) {
        return call(new Job("settings", operator, goal), () -> provider.proposeSettings(goal, schema));
    }

    Result analyzeRun(String operator, JsonNode evidence, JsonNode schema) {
        return call(new Job("analysis", operator, evidence), () -> provider.analyzeRun(evidence, schema));
    }

    Result proposeScript(String operator, String goal, JsonNode schema) {
        return call(new Job("script", operator, List.of(goal, schema)), () -> provider.proposeScript(goal, schema));
    }

    private Result call(Job job, Callable<String> task) {
        if (provider == null) return Result.failed(Issue.UNAVAILABLE);
        var candidate = new Flight(job, task, new AtomicBoolean());
        // Join only a request that is still running. A finished one stays in the map for a moment after its caller has the answer.
        var active = inFlight.compute(job, (key, running) -> running == null || running.isDone() ? candidate : running);
        if (active == candidate) {
            if (!slots.tryAcquire()) {
                candidate.cancel(false);
                metrics.counter("loadpilot.assistant.provider.saturated", "operation", job.operation()).increment();
            } else {
                var mdc = MDC.getCopyOfContextMap();
                try {
                    calls.execute(() -> {
                        var priorMdc = MDC.getCopyOfContextMap();
                        if (mdc != null) MDC.setContextMap(mdc);
                        else MDC.clear();
                        try {
                            candidate.run();
                        } finally {
                            if (priorMdc == null) MDC.clear();
                            else MDC.setContextMap(priorMdc);
                            Thread.interrupted();
                            candidate.releasePermit();
                        }
                    });
                } catch (RejectedExecutionException busy) {
                    candidate.releasePermit();
                    candidate.cancel(false);
                    metrics.counter("loadpilot.assistant.provider.saturated", "operation", job.operation()).increment();
                }
            }
        }
        try {
            return active.get(waitTimeoutSeconds, TimeUnit.SECONDS);
        } catch (CancellationException cancelled) {
            return Result.failed(active.cancellation);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return Result.failed(Issue.UNAVAILABLE);
        } catch (TimeoutException timeout) {
            active.timeOut();
            return Result.failed(Issue.TIMEOUT);
        } catch (ExecutionException unavailable) {
            return Result.failed(Issue.UNAVAILABLE);
        }
    }

    private Result perform(String operation, Callable<String> task) {
        long started = System.nanoTime();
        Result result;
        try {
            String answer = task.call();
            String invalidReason = answer == null || answer.isBlank() ? "blank"
                    : answer.length() > OUTPUT_LIMIT ? "too_long"
                    : containsCredentials(answer) ? "contains_credentials"
                    : answer.codePoints().anyMatch(cp -> Character.isISOControl(cp) && cp != '\n' && cp != '\r' && cp != '\t') ? "control_char"
                    : null;
            if (invalidReason != null) {
                String reqId = MDC.get("loadpilot.requestId");
                LOG.warn("assistant_provider_output_rejected request_id={} operation={} reason={} length={}",
                        reqId == null ? "-" : reqId, operation, invalidReason, answer == null ? 0 : answer.length());
                result = Result.failed(Issue.INVALID_RESPONSE);
            } else result = new Result(answer.strip(), null);
        } catch (ProviderFailure failure) {
            result = Result.failed(failure.issue());
        } catch (Exception unavailable) {
            result = Result.failed(Issue.UNAVAILABLE);
        }
        metrics.timer("loadpilot.assistant.provider", "operation", operation,
                "outcome", result.issue() == null ? "OK" : result.issue().name()).record(System.nanoTime() - started, TimeUnit.NANOSECONDS);
        return result;
    }

    @PreDestroy
    void close() { calls.shutdownNow(); }
}
