package dev.loadpilot.experiments;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.*;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

/** Explicit backend setting; enabling observation cannot enable public Start or worker activation. */
@Configuration(proxyBeanMethods=false)
@EnableScheduling
@ConditionalOnProperty(name="platform.execution.monitor-enabled",havingValue="true")
public class RunMonitorSchedule {
    @Bean public ThreadPoolTaskScheduler taskScheduler(){
        var scheduler=new ThreadPoolTaskScheduler();scheduler.setPoolSize(2);scheduler.setThreadNamePrefix("execution-");scheduler.setWaitForTasksToCompleteOnShutdown(false);return scheduler;
    }
    private final RunMonitor monitor;
    private static final Logger log=LoggerFactory.getLogger(RunMonitorSchedule.class);
    public RunMonitorSchedule(RunMonitor monitor) {this.monitor=monitor;}
    @Scheduled(fixedDelay=1000,initialDelay=1000) public void poll() {
        try {monitor.tick();}
        catch(RuntimeException unavailable) {log.warn("Run monitor queue is unavailable; polling will retry.");}
    }
}
