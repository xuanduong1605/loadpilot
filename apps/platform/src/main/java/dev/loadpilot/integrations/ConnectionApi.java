package dev.loadpilot.integrations;

import dev.loadpilot.targets.Target;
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
import java.util.Map;
import java.util.UUID;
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
    public ConnectionApi(ConnectionStore store, SecretCipher cipher, EndpointPolicy policy, SystemInspector inspector,
                         SystemRegistration registration, WorkerConnections workers, WorkerCredentialVerifier verifier,
                         WorkerTokenRenewer renewer) {
        this.store = store; this.cipher = cipher; this.policy = policy; this.inspector = inspector;
        this.registration = registration; this.workers = workers; this.verifier = verifier; this.renewer = renewer;
    }
    @GetMapping("/config") Map<String, Object> config(HttpServletRequest request) {
        return Map.of("encryptionAvailable", cipher.available(), "allowedOrigins", policy.origins(),
                "secureTransport", TransportGuards.secureTransport(request),
                "workerTokenAutoRenewal", renewer.isAutoRenewalEnabled(),
                "workerTokenRenewBeforeSeconds", renewer.renewBeforeExpirySeconds(),
                "workerTokenDurationSeconds", renewer.tokenDurationSeconds());
    }
    @GetMapping("/targets/{id}/connection") ConnectionStore.View connection(@PathVariable UUID id) { return store.view(id); }
    @GetMapping("/targets/{id}/status") Inspection status(@PathVariable UUID id) { return inspector.inspect(id); }
    @PutMapping("/targets/{id}/connection") ConnectionStore.View save(@PathVariable UUID id, @Valid @RequestBody ConnectionInput input, Principal actor, HttpServletRequest request) {
        TransportGuards.requireSecureTransport(request);
        return store.save(id, input, actor.getName());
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
