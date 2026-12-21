package dev.loadpilot.integrations;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.autoconfigure.condition.ConditionalOnExpression;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

/**
 * Explicit backend scheduler for automatic Kubernetes ServiceAccount token self-renewal.
 * Independently checks due worker execution tokens and read-only inspection tokens on separate
 * schedules, renewing each before expiry while preserving connection revision.
 */
@Configuration(proxyBeanMethods = false)
@EnableScheduling
@ConditionalOnExpression("${platform.execution.worker-token-renewal-enabled:false} or ${platform.connections.inspection-token-renewal-enabled:true}")
public class WorkerTokenRenewalSchedule {
    private static final Logger log = LoggerFactory.getLogger(WorkerTokenRenewalSchedule.class);
    private final WorkerTokenRenewer renewer;
    private final InspectionTokenRenewer inspectionRenewer;

    public WorkerTokenRenewalSchedule(WorkerTokenRenewer renewer) {
        this(renewer, null);
    }

    @Autowired
    public WorkerTokenRenewalSchedule(WorkerTokenRenewer renewer, InspectionTokenRenewer inspectionRenewer) {
        this.renewer = renewer;
        this.inspectionRenewer = inspectionRenewer;
    }

    @Bean
    static ThreadPoolTaskScheduler workerTokenRenewalScheduler() {
        var scheduler = new ThreadPoolTaskScheduler();
        scheduler.setPoolSize(2);
        scheduler.setThreadNamePrefix("token-renewal-");
        scheduler.setDaemon(true);
        scheduler.setWaitForTasksToCompleteOnShutdown(false);
        return scheduler;
    }

    @Scheduled(
            scheduler = "workerTokenRenewalScheduler",
            fixedDelayString = "${platform.execution.worker-token-renewal-check-interval-ms:300000}",
            initialDelayString = "${platform.execution.worker-token-renewal-initial-delay-ms:60000}")
    public void poll() {
        if (renewer == null || (inspectionRenewer != null && !renewer.isAutoRenewalEnabled())) return;
        try {
            renewer.renewDueTokens();
        } catch (RuntimeException unavailable) {
            log.warn("Worker token auto-renewal sweep failed; will retry on the next interval.");
        }
    }

    @Scheduled(
            scheduler = "workerTokenRenewalScheduler",
            fixedDelayString = "${platform.connections.inspection-token-renewal-check-interval-ms:60000}",
            initialDelayString = "${platform.connections.inspection-token-renewal-initial-delay-ms:30000}")
    public void pollInspection() {
        if (inspectionRenewer == null || !inspectionRenewer.isAutoRenewalEnabled()) return;
        try {
            inspectionRenewer.renewDueTokens();
        } catch (RuntimeException unavailable) {
            log.warn("Inspection token auto-renewal sweep failed; will retry on the next interval.");
        }
    }
}
