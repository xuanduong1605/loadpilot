package dev.loadpilot.experiments;

import java.util.UUID;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/experiments/runs")
public class RunMonitorApi {
    public record Status(boolean enabled, RunMonitorStore.View monitor, boolean reconcilingAutomatically, boolean operatorActionRequired) {
        public Status(boolean enabled, RunMonitorStore.View monitor) {
            this(enabled, monitor, enabled && monitor != null && !monitor.finished(),
                    !enabled && monitor != null && !monitor.finished());
        }
        public Status(boolean enabled, RunMonitorStore.View monitor, boolean reconcilingAutomatically) {
            this(enabled, monitor, reconcilingAutomatically, !reconcilingAutomatically && monitor != null && !monitor.finished());
        }
    }
    private final RunMonitorStore store;
    private final boolean enabled;
    public RunMonitorApi(RunMonitorStore store,@Value("${platform.execution.monitor-enabled:false}") boolean enabled) {this.store=store;this.enabled=enabled;}
    @GetMapping("/{id}/monitor") public Status get(@PathVariable UUID id) {return new Status(enabled,store.read(id));}
}
