package dev.loadpilot.integrations;

import com.fasterxml.jackson.annotation.JsonInclude;
import dev.loadpilot.targets.Target;
import dev.loadpilot.targets.TargetStore;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.AssertTrue;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.net.URI;
import java.security.Principal;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/integrations")
public class ConnectionApi {
    private final ConnectionStore store;
    private final SecretCipher cipher;
    private final EndpointPolicy policy;
    private final SystemInspector inspector;
    private final SystemRegistration registration;
    private final WorkerConnections workers;
    private final WorkerCredentialVerifier verifier;
    private final WorkerTokenRenewer renewer;
    private final InspectionCredentialVerifier inspectionVerifier;
    private final InspectionTokenRenewer inspectionRenewer;
    private final MetricCatalogService metricCatalog;
    private final TargetStore targets;

    public ConnectionApi(ConnectionStore store, SecretCipher cipher, EndpointPolicy policy, SystemInspector inspector,
                         SystemRegistration registration, WorkerConnections workers, WorkerCredentialVerifier verifier,
                         WorkerTokenRenewer renewer) {
        this(store, cipher, policy, inspector, registration, workers, verifier, renewer, null, null, null, null);
    }

    @Autowired
    public ConnectionApi(ConnectionStore store, SecretCipher cipher, EndpointPolicy policy, SystemInspector inspector,
                         SystemRegistration registration, WorkerConnections workers, WorkerCredentialVerifier verifier,
                         WorkerTokenRenewer renewer, InspectionCredentialVerifier inspectionVerifier,
                         InspectionTokenRenewer inspectionRenewer, MetricCatalogService metricCatalog,
                         TargetStore targets) {
        this.store = store; this.cipher = cipher; this.policy = policy; this.inspector = inspector;
        this.registration = registration; this.workers = workers; this.verifier = verifier; this.renewer = renewer;
        this.inspectionVerifier = inspectionVerifier; this.inspectionRenewer = inspectionRenewer;
        this.metricCatalog = metricCatalog; this.targets = targets;
    }

    @GetMapping("/config") Map<String, Object> config(HttpServletRequest request) {
        Map<String, Object> cfg = new LinkedHashMap<>();
        cfg.put("encryptionAvailable", cipher.available());
        cfg.put("allowedOrigins", policy.origins());
        cfg.put("secureTransport", TransportGuards.secureTransport(request));
        cfg.put("workerTokenAutoRenewal", renewer.isAutoRenewalEnabled());
        cfg.put("workerTokenRenewBeforeSeconds", renewer.renewBeforeExpirySeconds());
        cfg.put("workerTokenDurationSeconds", renewer.tokenDurationSeconds());
        if (inspectionRenewer != null) {
            cfg.put("inspectionTokenAutoRenewal", inspectionRenewer.isAutoRenewalEnabled());
            cfg.put("inspectionTokenRenewBeforeSeconds", inspectionRenewer.renewBeforeExpirySeconds());
            cfg.put("inspectionTokenDurationSeconds", inspectionRenewer.tokenDurationSeconds());
        }
        return cfg;
    }

    @GetMapping("/targets/{id}/connection") ConnectionStore.View connection(@PathVariable UUID id) {
        ConnectionStore.View view = store.view(id);
        if (inspectionRenewer != null && view.revision() > 0) {
            boolean activeRenew = view.inherited()
                    ? (targets != null && inspectionRenewer.isRenewingProject(targets.get(id).namespace()))
                    : inspectionRenewer.isRenewingTarget(id);
            if (activeRenew) {
                return new ConnectionStore.View(
                        view.revision(), view.kubernetesUrl(), view.kubernetesCa(), view.hasKubernetesToken(),
                        view.prometheusUrl(), view.prometheusCa(), view.hasPrometheusToken(), view.updatedAt(),
                        view.worker(), view.inherited(), view.kubernetesTokenExpiresAt(), view.kubernetesTokenExpiringSoon(),
                        view.prometheusTokenExpiresAt(), view.prometheusTokenExpiringSoon(),
                        view.version(), view.prometheusVersion(), view.prometheusAuthMode(),
                        view.inspectionAccountName(), view.inspectionAccountUid(), view.inspectionAutoRenewable(),
                        "RENEWING", "Automatic inspection token renewal is in progress.", view.inspectionLastRenewedAt());
            }
        }
        return view;
    }

    @GetMapping("/targets/{id}/status") Inspection status(@PathVariable UUID id) { return inspector.inspect(id); }

    @PutMapping("/targets/{id}/connection") ConnectionStore.View save(@PathVariable UUID id, @Valid @RequestBody ConnectionInput input, Principal actor, HttpServletRequest request) {
        TransportGuards.requireSecureTransport(request);
        InspectionCredentialVerifier.Identity verified = null;
        if (input.shouldVerifyAndEnroll() && inspectionVerifier != null && targets != null) {
            Target target = targets.get(id);
            String tokenToVerify = input.kubernetesToken();
            if (tokenToVerify == null || tokenToVerify.isBlank()) {
                var existing = store.readDirectInspectionForVerify(id);
                tokenToVerify = existing == null ? "" : existing.token();
            }
            if (tokenToVerify == null || tokenToVerify.isBlank()) throw ConnectionProblem.invalid();
            String endpoint = store.validateWorkerEndpoint(input.kubernetesUrl(), input.kubernetesCa());
            String promAuthMode = input.normalizedPrometheusAuthMode();
            ConnectionStore.SharedPrometheusProxy sharedProxy = null;
            if ("SHARED_KUBERNETES".equals(promAuthMode)) {
                ConnectionStore.validatePrometheusAuthMode(promAuthMode, endpoint, input.prometheusUrl().trim());
                sharedProxy = ConnectionStore.parseSharedPrometheusProxy(input.prometheusUrl().trim());
            }
            try {
                verified = inspectionVerifier.verify(endpoint, input.kubernetesCa().trim(), tokenToVerify.trim(),
                        target.namespace(), target.deployment(), sharedProxy);
                InspectionCredentialVerifier.assertExpectedIdentity(
                        verified, target.namespace(), input.expectedServiceAccount(), input.expectedServiceAccountUid());
            } catch (InspectionCredentialVerifier.Failure failure) {
                throw new ConnectionProblem(failure.state() == InspectionCredentialVerifier.State.BUSY ? 429 : 422,
                        "INSPECTION_" + failure.state().name(), failure.getMessage());
            }
        }
        ConnectionStore.View saved = store.save(id, input, verified, actor.getName());
        if (metricCatalog != null) metricCatalog.evictTarget(id);
        return saved;
    }

    @DeleteMapping("/targets/{id}/connection")
    ConnectionStore.View deleteConnection(@PathVariable UUID id, Principal actor) {
        ConnectionStore.View result = store.deleteConnection(id, actor == null ? "system" : actor.getName());
        if (metricCatalog != null) metricCatalog.evictTarget(id);
        return result;
    }

    @PostMapping("/targets/{id}/connection/verify")
    InspectionTokenRenewer.Outcome verifyInspectionConnection(@PathVariable UUID id, Principal actor) {
        if (inspectionRenewer == null) throw ConnectionProblem.unavailable();
        return inspectionRenewer.verifyAndEnrollTarget(id, actor == null ? null : actor.getName());
    }

    @PostMapping("/targets/{id}/connection/renew")
    InspectionTokenRenewer.Outcome renewInspectionConnection(@PathVariable UUID id, Principal actor) {
        if (inspectionRenewer == null) throw ConnectionProblem.unavailable();
        InspectionTokenRenewer.Outcome outcome = inspectionRenewer.renewTargetNow(id, actor == null ? null : actor.getName());
        if (outcome.renewed() && metricCatalog != null) metricCatalog.evictTarget(id);
        return outcome;
    }

    @GetMapping("/targets/{id}/metrics/catalog")
    MetricCatalogService.MetricCatalog metricsCatalog(
            @PathVariable UUID id,
            @RequestParam(required = false) String pod,
            @RequestParam(defaultValue = "false") boolean refresh) {
        if (metricCatalog == null) throw ConnectionProblem.unavailable();
        return metricCatalog.catalog(id, pod, refresh);
    }

    @GetMapping("/targets/{id}/metrics/query")
    MetricCatalogService.SeriesResponse queryMetrics(
            @PathVariable UUID id,
            @RequestParam String metricId,
            @RequestParam(defaultValue = "15m") String range,
            @RequestParam(required = false) String pod) {
        if (metricCatalog == null) throw ConnectionProblem.unavailable();
        return metricCatalog.querySeries(id, metricId, range, pod);
    }

    public record MonitoringServiceBindingInput(
            @Min(1) long targetRevision,
            @Size(max = 63) @Pattern(regexp = "|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?") String serviceName) {}

    public record MonitoringServiceBindingResult(
            Target target,
            @JsonInclude(JsonInclude.Include.NON_NULL) SystemInspector.VerifiedService verifiedService) {}

    @PutMapping("/targets/{id}/metrics/service-binding")
    MonitoringServiceBindingResult bindMonitoringService(
            @PathVariable UUID id,
            @Valid @RequestBody MonitoringServiceBindingInput input,
            Principal actor) {
        if (targets == null) throw ConnectionProblem.unavailable();
        String who = actor == null ? "system" : actor.getName();
        String requested = input.serviceName() == null ? "" : input.serviceName().trim();
        if (requested.isEmpty()) {
            Target updated = targets.bindMonitoringService(id, input.targetRevision(), null, null, who);
            if (metricCatalog != null) metricCatalog.evictTarget(id);
            return new MonitoringServiceBindingResult(updated, null);
        }
        SystemInspector.VerifiedService verified = inspector.verifyMonitoringServiceSelection(id, requested);
        Target updated = targets.bindMonitoringService(id, input.targetRevision(), verified.name(), verified.uid(), who);
        if (metricCatalog != null) metricCatalog.evictTarget(id);
        return new MonitoringServiceBindingResult(updated, verified);
    }

    public record ExecutionCredential(@Min(0) long version, @Min(1) long targetRevision,
            @NotBlank @Size(max=2048) String url, @NotNull @Size(max=16384) String ca,
            @NotBlank @Size(max=63) @Pattern(regexp="[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?") String namespace,
            @NotBlank @Size(max=8192) @Pattern(regexp="[A-Za-z0-9._~+/=\\-]+") String token,
            @AssertTrue boolean scopeAcknowledged) {
        @Override public String toString() { return "ExecutionCredential[credentials=redacted]"; }
    }
    @PutMapping("/targets/{id}/execution-credential")
    ConnectionStore.View saveExecutionCredential(@PathVariable UUID id, @Valid @RequestBody ExecutionCredential input,
                                                  Principal actor, HttpServletRequest request) {
        TransportGuards.requireSecureTransport(request);
        return workers.save(id, input, actor.getName());
    }
    @PostMapping("/targets/{id}/execution-credential/check")
    WorkerCredentialVerifier.Check checkExecutionCredential(@PathVariable UUID id) { return workers.checkAndRemember(id); }
    @PostMapping("/targets/{id}/execution-credential/renew")
    WorkerTokenRenewer.Outcome renewExecutionCredential(@PathVariable UUID id, Principal actor) {
        return renewer.renewTargetNow(id, actor == null ? null : actor.getName());
    }
    @PostMapping("/preview-check")
    SystemInspector.PreviewInspection previewCheck(@Valid @RequestBody SystemInspector.PreviewInput input, HttpServletRequest request) {
        TransportGuards.requireSecureTransport(request);
        return inspector.preview(input, verifier);
    }
    @GetMapping("/targets/{id}/discover-services")
    SystemInspector.DiscoveryResult discoverServicesForTarget(@PathVariable UUID id) {
        return inspector.discoverServices(id);
    }
    @PostMapping("/discover-services")
    SystemInspector.DiscoveryResult discoverServices(@Valid @RequestBody SystemInspector.DiscoveryInput input, HttpServletRequest request) {
        TransportGuards.requireSecureTransport(request);
        return inspector.discoverServices(input);
    }
    @PostMapping("/systems") ResponseEntity<Target> register(
            @Valid @RequestBody SystemRegistration.Input input, Principal actor, HttpServletRequest request) {
        TransportGuards.requireSecureTransport(request);
        var target = registration.register(input, actor.getName());
        return ResponseEntity.created(URI.create("/api/targets/" + target.id())).body(target);
    }
}
