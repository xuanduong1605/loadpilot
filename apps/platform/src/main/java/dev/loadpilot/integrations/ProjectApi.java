package dev.loadpilot.integrations;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import java.security.Principal;
import java.util.Map;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/projects")
public class ProjectApi {
    private final ProjectStore projects;
    private final WorkerCredentialVerifier verifier;
    private final SystemInspector inspector;
    private final WorkerTokenRenewer renewer;

    public ProjectApi(ProjectStore projects, WorkerCredentialVerifier verifier, SystemInspector inspector,
                      WorkerTokenRenewer renewer) {
        this.projects = projects;
        this.verifier = verifier;
        this.inspector = inspector;
        this.renewer = renewer;
    }

    @GetMapping
    Map<String, Object> list() {
        return Map.of("items", projects.list());
    }

    @GetMapping("/{namespace}")
    ProjectStore.ProjectView get(@PathVariable String namespace) {
        return projects.get(namespace);
    }

    @PutMapping("/{namespace}")
    ProjectStore.ProjectView upsert(@PathVariable String namespace, @Valid @RequestBody ProjectStore.UpsertInput input, Principal actor) {
        return projects.upsert(namespace, input, actor == null ? "system" : actor.getName());
    }

    @DeleteMapping("/{namespace}")
    void delete(@PathVariable String namespace, Principal actor) {
        projects.delete(namespace, actor == null ? "system" : actor.getName());
    }

    @PutMapping("/{namespace}/connection")
    ProjectStore.ProjectView saveConnection(
            @PathVariable String namespace,
            @Valid @RequestBody ProjectStore.ProjectConnectionInput input,
            HttpServletRequest request,
            Principal actor) {
        TransportGuards.requireSecureTransport(request);
        return projects.saveConnection(namespace, input, actor == null ? "system" : actor.getName());
    }

    @PutMapping("/{namespace}/worker")
    ProjectStore.ProjectView saveWorker(
            @PathVariable String namespace,
            @Valid @RequestBody ProjectStore.ProjectWorkerInput input,
            HttpServletRequest request,
            Principal actor) {
        TransportGuards.requireSecureTransport(request);
        return projects.saveWorker(namespace, input, verifier, actor == null ? "system" : actor.getName());
    }

    @PostMapping("/{namespace}/worker/renew")
    WorkerTokenRenewer.Outcome renewWorker(@PathVariable String namespace, Principal actor) {
        return renewer.renewProjectNow(namespace, actor == null ? null : actor.getName());
    }

    @GetMapping("/{namespace}/discover-services")
    SystemInspector.DiscoveryResult discoverServices(@PathVariable String namespace) {
        return inspector.discoverServicesForProject(namespace);
    }
}
