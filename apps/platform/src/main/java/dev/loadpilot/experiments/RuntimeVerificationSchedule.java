package dev.loadpilot.experiments;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.TaskScheduler;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

/** Dedicated scheduler for runtime verification lease expiry, bounded retries, and proactive pre-expiry refresh. */
@Configuration(proxyBeanMethods = false)
public class RuntimeVerificationSchedule {
    private static final Logger log = LoggerFactory.getLogger(RuntimeVerificationSchedule.class);
    private final RuntimeVerificationService service;

    public RuntimeVerificationSchedule(RuntimeVerificationService service) {
        this.service = service;
    }

    @Bean(name = "runtimeVerificationScheduler")
    static TaskScheduler runtimeVerificationScheduler() {
        var scheduler = new ThreadPoolTaskScheduler();
        scheduler.setPoolSize(1);
        scheduler.setThreadNamePrefix("runtime-verif-");
        scheduler.setDaemon(true);
        scheduler.initialize();
        return scheduler;
    }

    @Scheduled(
            fixedDelayString = "${platform.execution.runtime-verification-check-interval-ms:15000}",
            initialDelayString = "${platform.execution.runtime-verification-initial-delay-ms:10000}",
            scheduler = "runtimeVerificationScheduler")
    public void tick() {
        try {
            service.scheduledTick();
        } catch (RuntimeException failed) {
            log.warn("runtime_verification_tick_failed exception={}", failed.getClass().getSimpleName());
        }
    }
}
