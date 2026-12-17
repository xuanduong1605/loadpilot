package dev.loadpilot.integrations;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

/**
 * Explicit backend scheduler for automatic worker ServiceAccount token self-renewal.
 * Checks due tokens periodically (default every 5 minutes) and renews any token within
 * its renewal lead window (default 30 minutes before expiry) for 1 hour.
 */
@Configuration(proxyBeanMethods = false)
@EnableScheduling
@ConditionalOnProperty(name = "platform.execution.worker-token-renewal-enabled", havingValue = "true")
public class WorkerTokenRenewalSchedule {
    private static final Logger log = LoggerFactory.getLogger(WorkerTokenRenewalSchedule.class);
    private final WorkerTokenRenewer renewer;

    public WorkerTokenRenewalSchedule(WorkerTokenRenewer renewer) {
        this.renewer = renewer;
    }

    @Bean
    static ThreadPoolTaskScheduler workerTokenRenewalScheduler() {
        var scheduler = new ThreadPoolTaskScheduler();
        scheduler.setPoolSize(1);
        scheduler.setThreadNamePrefix("worker-token-renewal-");
        scheduler.setWaitForTasksToCompleteOnShutdown(false);
        return scheduler;
    }

    @Scheduled(
            scheduler = "workerTokenRenewalScheduler",
            fixedDelayString = "${platform.execution.worker-token-renewal-check-interval-ms:300000}",
            initialDelayString = "${platform.execution.worker-token-renewal-initial-delay-ms:60000}")
    public void poll() {
        try {
            renewer.renewDueTokens();
        } catch (RuntimeException unavailable) {
            log.warn("Worker token auto-renewal sweep failed; will retry on the next interval.");
        }
    }
}
