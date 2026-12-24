package dev.loadpilot.optimization;

import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

/** One thread moves optimizations forward, so a change and its restore can never overlap. */
@Configuration(proxyBeanMethods = false)
@EnableScheduling
@ConditionalOnProperty(name = "platform.execution.monitor-enabled", havingValue = "true")
public class OptimizationSchedule {
    private final OptimizationRunner runner;

    public OptimizationSchedule(OptimizationRunner runner) { this.runner = runner; }

    @Bean
    static ThreadPoolTaskScheduler optimizationScheduler() {
        var scheduler = new ThreadPoolTaskScheduler();
        scheduler.setPoolSize(1);
        scheduler.setThreadNamePrefix("optimization-");
        return scheduler;
    }

    @Scheduled(scheduler = "optimizationScheduler", fixedDelay = 3000, initialDelay = 5000)
    public void poll() { runner.tick(); }
}
