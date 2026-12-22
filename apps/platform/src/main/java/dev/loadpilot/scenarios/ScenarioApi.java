package dev.loadpilot.scenarios;

import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import java.net.URI;
import java.security.Principal;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/scenarios")
public class ScenarioApi {
    public record Input(@NotBlank @Size(max=120) String name, @NotBlank @Size(max=65536) String source,
                        @Positive Integer expectedVersion) {}
    public record Rename(@NotBlank @Size(max=120) String name) {}
    public record Renamed(UUID scenarioId, String name) {}
    public record Summary(UUID id, String name, int latestVersion, OffsetDateTime createdAt, OffsetDateTime updatedAt) {
        public Summary(UUID id, String name, int latestVersion, OffsetDateTime createdAt) {
            this(id, name, latestVersion, createdAt, createdAt);
        }
    }
    public record Page(List<Summary> items, long total, int offset, int limit) {}
    public record Version(UUID scenarioId, String name, int version, String source, String sha256,
                          String createdBy, OffsetDateTime createdAt, boolean approved) {}
    private final ScenarioStore store;
    public ScenarioApi(ScenarioStore store) { this.store = store; }
    @GetMapping public Page list(@RequestParam(defaultValue="0") int offset, @RequestParam(defaultValue="12") int limit) { return store.list(offset, limit); }
    @GetMapping("/{id}") public Version latest(@PathVariable UUID id) { return store.latest(id); }
    @GetMapping("/{id}/latest-approved") public ResponseEntity<Version> latestApproved(@PathVariable UUID id) {
        return ResponseEntity.of(store.latestApproved(id));
    }
    @GetMapping("/{id}/versions/{version}") public Version version(@PathVariable UUID id, @PathVariable int version) { return store.version(id, version); }
    @PostMapping public ResponseEntity<Version> create(@Valid @RequestBody Input input, Principal actor) {
        var version = store.save(null, input, actor.getName());
        return ResponseEntity.created(URI.create("/api/scenarios/" + version.scenarioId() + "/versions/1")).body(version);
    }
    @PutMapping("/{id}/name") public Renamed rename(@PathVariable UUID id, @Valid @RequestBody Rename input, Principal actor) { return store.rename(id, input.name(), actor.getName()); }
    @PostMapping("/{id}/versions") public Version save(@PathVariable UUID id, @Valid @RequestBody Input input, Principal actor) { return store.save(id, input, actor.getName()); }
}
