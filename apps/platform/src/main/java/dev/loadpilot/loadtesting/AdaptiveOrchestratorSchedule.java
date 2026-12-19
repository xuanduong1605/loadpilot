package dev.loadpilot.loadtesting;

import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

/** Dedicated scheduler for bounded adaptive capacity orchestration when background monitoring is enabled. */
@Configuration(proxyBeanMethods = false)
@EnableScheduling
@ConditionalOnProperty(name = "platform.execution.monitor-enabled", havingValue = "true")
public class AdaptiveOrchestratorSchedule {
    private final AdaptiveOrchestrator orchestrator;

    public AdaptiveOrchestratorSchedule(AdaptiveOrchestrator orchestrator) {
        this.orchestrator = orchestrator;
    }

    @Bean
    static ThreadPoolTaskScheduler adaptiveOrchestratorScheduler() {
        var scheduler = new ThreadPoolTaskScheduler();
        scheduler.setPoolSize(1);
        scheduler.setThreadNamePrefix("adaptive-orchestrator-");
        scheduler.setWaitForTasksToCompleteOnShutdown(false);
        return scheduler;
    }

    @Scheduled(
            scheduler = "adaptiveOrchestratorScheduler",
            fixedDelayString = "${platform.execution.adaptive-poll-ms:3000}",
            initialDelayString = "${platform.execution.adaptive-initial-delay-ms:5000}")
    public void poll() {
        orchestrator.scheduledTick();
    }
}
