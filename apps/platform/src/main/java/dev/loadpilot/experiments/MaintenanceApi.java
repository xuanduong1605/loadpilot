package dev.loadpilot.experiments;

import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import java.security.Principal;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/system/maintenance")
public class MaintenanceApi {
    public record AcquireRequest(
            @NotBlank @Size(max = 120) String ownerId,
            @Size(max = 240) String reason,
            @Min(30) @Max(3600) int ttlSeconds
    ) {}

    public record ReleaseRequest(@Size(max = 120) String ownerId) {}

    private final MaintenanceLockService maintenance;

    public MaintenanceApi(MaintenanceLockService maintenance) {
        this.maintenance = maintenance;
    }

    @GetMapping
    public MaintenanceLockService.LockState status() {
        return maintenance.status();
    }

    @PostMapping("/acquire")
    public MaintenanceLockService.LockState acquire(@Valid @RequestBody AcquireRequest request, Principal actor) {
        return maintenance.acquire(request.ownerId(), request.reason(), request.ttlSeconds(), actor.getName());
    }

    @PostMapping("/release")
    public MaintenanceLockService.LockState release(@RequestBody(required = false) ReleaseRequest request, Principal actor) {
        return maintenance.release(request == null ? null : request.ownerId(), actor.getName());
    }

    @PostMapping("/reconcile")
    public MaintenanceLockService.ReconciliationReport reconcile() {
        return maintenance.reconcileOnStartup();
    }
}
