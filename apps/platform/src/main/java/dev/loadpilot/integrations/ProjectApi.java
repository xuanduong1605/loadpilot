package dev.loadpilot.integrations;

import dev.loadpilot.targets.Target;
import dev.loadpilot.targets.TargetInput;
import dev.loadpilot.targets.TargetStore;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotEmpty;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.security.Principal;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/projects")
public class ProjectApi {
    private static final String DNS_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
    private static final String DNS_SUBDOMAIN = "[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?";

    private final ProjectStore projects;
    private final WorkerCredentialVerifier verifier;
    private final SystemInspector inspector;
    private final WorkerTokenRenewer renewer;
    private final InspectionCredentialVerifier inspectionVerifier;
    private final InspectionTokenRenewer inspectionRenewer;
    private final TargetStore targets;
    private final MetricCatalogService metricCatalog;
    private final EndpointPolicy policy;

    public ProjectApi(ProjectStore projects, WorkerCredentialVerifier verifier, SystemInspector inspector,
                      WorkerTokenRenewer renewer) {
        this(projects, verifier, inspector, renewer, null, null, null, null, null);
    }

    @Autowired
    public ProjectApi(ProjectStore projects, WorkerCredentialVerifier verifier, SystemInspector inspector,
                      WorkerTokenRenewer renewer, InspectionCredentialVerifier inspectionVerifier,
                      InspectionTokenRenewer inspectionRenewer, TargetStore targets,
                      MetricCatalogService metricCatalog, EndpointPolicy policy) {
        this.projects = projects;
        this.verifier = verifier;
        this.inspector = inspector;
        this.renewer = renewer;
        this.inspectionVerifier = inspectionVerifier;
        this.inspectionRenewer = inspectionRenewer;
        this.targets = targets;
        this.metricCatalog = metricCatalog;
        this.policy = policy;
    }

    public record BatchServiceItem(
            @NotBlank @Size(max = 100) String name,
            @NotBlank @Size(max = 2048) String baseUrl,
            @NotBlank @Size(max = 253) @Pattern(regexp = DNS_SUBDOMAIN) String deployment,
            @NotBlank @Size(max = 63) @Pattern(regexp = DNS_LABEL) String container,
            @Pattern(regexp = "^(?:|DEVELOPMENT|STAGING|PRODUCTION)$") String environment,
            @Size(max = 63) @Pattern(regexp = "^(?:|" + DNS_LABEL + ")$") String monitoringServiceName,
            @Size(max = 128) @Pattern(regexp = "[^\\p{Cntrl}]*") String monitoringServiceUid) {
        public BatchServiceItem(String name, String baseUrl, String deployment, String container, String environment) {
            this(name, baseUrl, deployment, container, environment, null, null);
        }
    }

    public record BatchServicesInput(@NotEmpty @Size(max = 50) List<@Valid BatchServiceItem> services) {}

    public record BatchServicesResult(String namespace, List<Target> created, List<String> skipped) {}

    @GetMapping
    Map<String, Object> list() {
        List<ProjectStore.ProjectView> items = projects.list().stream()
                .map(this::withLiveRenewalStatus)
                .toList();
        return Map.of("items", items);
    }

    @GetMapping("/{namespace}")
    ProjectStore.ProjectView get(@PathVariable String namespace) {
        return withLiveRenewalStatus(projects.get(namespace));
    }

    @PutMapping("/{namespace}")
    ProjectStore.ProjectView upsert(@PathVariable String namespace, @Valid @RequestBody ProjectStore.UpsertInput input, Principal actor) {
        return withLiveRenewalStatus(projects.upsert(namespace, input, actor == null ? "system" : actor.getName()));
    }

    @DeleteMapping("/{namespace}")
    void delete(@PathVariable String namespace, Principal actor) {
        projects.delete(namespace, actor == null ? "system" : actor.getName());
        if (metricCatalog != null) metricCatalog.evictNamespace(namespace);
    }

    @PutMapping("/{namespace}/connection")
    ProjectStore.ProjectView saveConnection(
            @PathVariable String namespace,
            @Valid @RequestBody ProjectStore.ProjectConnectionInput input,
            HttpServletRequest request,
            Principal actor) {
        TransportGuards.requireSecureTransport(request);
        String ns = ProjectStore.normalizeNamespace(namespace);
        InspectionCredentialVerifier.Identity verified = null;
        if (input.shouldVerifyAndEnroll() && inspectionVerifier != null && policy != null) {
            String tokenToVerify = input.kubernetesToken();
            if (tokenToVerify == null || tokenToVerify.isBlank()) {
                var existing = projects.readInspectionForVerify(ns);
                tokenToVerify = existing == null ? "" : existing.token();
            }
            if (tokenToVerify == null || tokenToVerify.isBlank()) throw ConnectionProblem.invalid();
            String endpoint = ConnectionStore.validateClusterEndpoint(policy, input.kubernetesUrl().trim(), input.kubernetesCa().trim());
            String promAuthMode = input.normalizedPrometheusAuthMode();
            ConnectionStore.SharedPrometheusProxy sharedProxy = null;
            if ("SHARED_KUBERNETES".equals(promAuthMode)) {
                ConnectionStore.validatePrometheusAuthMode(promAuthMode, endpoint, input.prometheusUrl().trim());
                sharedProxy = ConnectionStore.parseSharedPrometheusProxy(input.prometheusUrl().trim());
            }
            try {
                verified = inspectionVerifier.verify(endpoint, input.kubernetesCa().trim(), tokenToVerify.trim(),
                        ns, null, sharedProxy);
                InspectionCredentialVerifier.assertExpectedIdentity(
                        verified, ns, input.expectedServiceAccount(), input.expectedServiceAccountUid());
            } catch (InspectionCredentialVerifier.Failure failure) {
                throw new ConnectionProblem(failure.state() == InspectionCredentialVerifier.State.BUSY ? 429 : 422,
                        "INSPECTION_" + failure.state().name(), failure.getMessage());
            }
        }
        ProjectStore.ProjectView saved = projects.saveConnection(ns, input, verified, actor == null ? "system" : actor.getName());
        if (metricCatalog != null) metricCatalog.evictNamespace(ns);
        return withLiveRenewalStatus(saved);
    }

    @DeleteMapping("/{namespace}/connection")
    ProjectStore.ProjectView deleteConnection(@PathVariable String namespace, Principal actor) {
        String ns = ProjectStore.normalizeNamespace(namespace);
        ProjectStore.ProjectView result = projects.deleteConnection(ns, actor == null ? "system" : actor.getName());
        if (metricCatalog != null) metricCatalog.evictNamespace(ns);
        return withLiveRenewalStatus(result);
    }

    @PostMapping("/{namespace}/connection/verify")
    InspectionTokenRenewer.Outcome verifyInspectionConnection(@PathVariable String namespace, Principal actor) {
        if (inspectionRenewer == null) throw ConnectionProblem.unavailable();
        return inspectionRenewer.verifyAndEnrollProject(namespace, actor == null ? null : actor.getName());
    }

    @PostMapping("/{namespace}/connection/renew")
    InspectionTokenRenewer.Outcome renewInspectionConnection(@PathVariable String namespace, Principal actor) {
        if (inspectionRenewer == null) throw ConnectionProblem.unavailable();
        InspectionTokenRenewer.Outcome outcome = inspectionRenewer.renewProjectNow(namespace, actor == null ? null : actor.getName());
        if (outcome.renewed() && metricCatalog != null) metricCatalog.evictNamespace(namespace);
        return outcome;
    }

    @PostMapping("/{namespace}/services/batch")
    BatchServicesResult batchRegisterServices(
            @PathVariable String namespace,
            @Valid @RequestBody BatchServicesInput input,
            Principal actor) {
        if (targets == null) throw ConnectionProblem.unavailable();
        String ns = ProjectStore.normalizeNamespace(namespace);
        String who = actor == null ? "system" : actor.getName();
        boolean prodLocked = false;
        try {
            prodLocked = projects.get(ns).productionLocked();
        } catch (ConnectionProblem missing) {
            projects.upsert(ns, new ProjectStore.UpsertInput(ns, "", false), who);
        }

        List<Target> existing = targets.list(0, 100, false).items().stream()
                .filter(t -> ns.equals(t.namespace()))
                .toList();
        List<Target> created = new ArrayList<>();
        List<String> skipped = new ArrayList<>();

        for (BatchServiceItem item : input.services()) {
            String name = item.name().trim();
            String deployment = item.deployment().trim();
            String container = item.container().trim();
            boolean alreadyExists = existing.stream().anyMatch(t ->
                    t.name().equalsIgnoreCase(name)
                            || (t.deployment().equals(deployment) && t.container().equals(container)));
            if (alreadyExists) {
                skipped.add(name);
                continue;
            }
            String env = item.environment() != null && !item.environment().isBlank()
                    ? item.environment()
                    : (prodLocked ? "PRODUCTION" : "STAGING");
            try {
                // Register with null credentialRef/monitoringRef so every service inherits project_connection automatically.
                Target saved = targets.create(new TargetInput(
                        name, item.baseUrl().trim(), env, ns, deployment, container, null, null, null,
                        item.monitoringServiceName(), item.monitoringServiceUid()), who);
                created.add(saved);
            } catch (DuplicateKeyException dup) {
                skipped.add(name);
            }
        }
        return new BatchServicesResult(ns, List.copyOf(created), List.copyOf(skipped));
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

    private ProjectStore.ProjectView withLiveRenewalStatus(ProjectStore.ProjectView view) {
        if (inspectionRenewer == null || !view.hasClusterConnection()) return view;
        if (!inspectionRenewer.isRenewingProject(view.namespace())) return view;
        return new ProjectStore.ProjectView(
                view.namespace(), view.name(), view.defaultBaseUrl(), view.productionLocked(), view.revision(),
                view.updatedAt(), view.hasClusterConnection(), view.connectionRevision(), view.kubernetesUrl(),
                view.kubernetesCa(), view.prometheusUrl(), view.prometheusCa(), view.hasPrometheusToken(),
                view.worker(), view.connectionVersion(), view.prometheusVersion(), view.prometheusAuthMode(),
                view.inspectionAccountName(), view.inspectionAccountUid(), view.inspectionAutoRenewable(),
                view.kubernetesTokenExpiresAt(), view.kubernetesTokenExpiringSoon(),
                view.prometheusTokenExpiresAt(), view.prometheusTokenExpiringSoon(),
                "RENEWING", "Automatic inspection token renewal is in progress.", view.inspectionLastRenewedAt());
    }
}
