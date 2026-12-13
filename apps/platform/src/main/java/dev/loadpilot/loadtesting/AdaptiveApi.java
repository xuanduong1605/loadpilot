package dev.loadpilot.loadtesting;

import jakarta.validation.Valid;
import java.net.URI;
import java.security.Principal;
import java.util.List;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/experiments/adaptive")
public class AdaptiveApi {
    private final AdaptiveSessionStore store;

    public AdaptiveApi(AdaptiveSessionStore store) {
        this.store = store;
    }

    @PostMapping
    public ResponseEntity<AdaptiveSessionStore.SessionView> create(
            @Valid @RequestBody AdaptiveSessionStore.CreateRequest request, Principal actor) {
        var view = store.create(request.snapshotId(), actor.getName());
        return ResponseEntity.created(URI.create("/api/experiments/adaptive/" + view.summary().id())).body(view);
    }

    @GetMapping
    public List<AdaptiveSessionStore.SessionSummary> list(
            @RequestParam(required = false) UUID targetId,
            @RequestParam(defaultValue = "25") int limit) {
        return store.list(targetId, limit);
    }

    @GetMapping("/{id}")
    public AdaptiveSessionStore.SessionView get(@PathVariable UUID id) {
        return store.get(id);
    }

    @PostMapping("/{id}/stop")
    public AdaptiveSessionStore.SessionView stop(@PathVariable UUID id, Principal actor) {
        return store.stop(id, actor.getName());
    }
}
