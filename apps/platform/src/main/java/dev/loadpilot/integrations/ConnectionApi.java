package dev.loadpilot.integrations;

import jakarta.validation.Valid;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.constraints.AssertTrue;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.security.Principal;
import java.util.Map;
import java.util.UUID;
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
    public ConnectionApi(ConnectionStore store, SecretCipher cipher, EndpointPolicy policy, SystemInspector inspector,
                         SystemRegistration registration, WorkerConnections workers) {
        this.store = store; this.cipher = cipher; this.policy = policy; this.inspector = inspector; this.registration = registration; this.workers = workers;
    }
    @GetMapping("/config") Map<String, Object> config() { return Map.of("encryptionAvailable", cipher.available(), "allowedOrigins", policy.origins()); }
    @GetMapping("/targets/{id}/connection") ConnectionStore.View connection(@PathVariable UUID id) { return store.view(id); }
    @GetMapping("/targets/{id}/status") Inspection status(@PathVariable UUID id) { return inspector.inspect(id); }
    @PutMapping("/targets/{id}/connection") ConnectionStore.View save(@PathVariable UUID id, @Valid @RequestBody ConnectionInput input, Principal actor, HttpServletRequest request) {
        requireSecureTransport(request);
        return store.save(id, input, actor.getName());
    }
    record ExecutionCredential(@Min(0) long version, @Min(1) long targetRevision,
            @NotBlank @Size(max=2048) String url, @jakarta.validation.constraints.NotNull @Size(max=16384) String ca,
            @NotBlank @Size(max=63) @Pattern(regexp="[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?") String namespace,
            @NotBlank @Size(max=8192) @Pattern(regexp="[A-Za-z0-9._~+/=\\-]+") String token,
            @AssertTrue boolean scopeAcknowledged) {
        @Override public String toString() { return "ExecutionCredential[credentials=redacted]"; }
    }
    @PutMapping("/targets/{id}/execution-credential")
    ConnectionStore.View saveExecutionCredential(@PathVariable UUID id, @Valid @RequestBody ExecutionCredential input,
                                                  Principal actor, HttpServletRequest request) {
        requireSecureTransport(request);
        return workers.save(id, input, actor.getName());
    }
    @PostMapping("/targets/{id}/execution-credential/check")
    WorkerCredentialVerifier.Check checkExecutionCredential(@PathVariable UUID id) { return workers.checkAndRemember(id); }
    @PostMapping("/systems") org.springframework.http.ResponseEntity<dev.loadpilot.targets.Target> register(
            @Valid @RequestBody SystemRegistration.Input input, Principal actor, HttpServletRequest request) {
        requireSecureTransport(request);
        var target = registration.register(input, actor.getName());
        return org.springframework.http.ResponseEntity.created(java.net.URI.create("/api/targets/" + target.id())).body(target);
    }
    private void requireSecureTransport(HttpServletRequest request) {
        boolean loopbackHost = java.util.Set.of("localhost", "127.0.0.1", "[::1]", "::1").contains(request.getServerName());
        boolean loopbackPeer = java.util.Set.of("127.0.0.1", "0:0:0:0:0:0:0:1", "::1").contains(request.getRemoteAddr());
        // Tomcat can mark any request from a configured proxy address, including a direct local client.
        boolean forwarded = request.getHeader("Forwarded") != null || request.getHeader("X-Forwarded-For") != null
                || request.getHeader("X-Forwarded-Proto") != null || request.getHeader("X-Forwarded-Host") != null;
        if (!request.isSecure() && (!loopbackHost || !loopbackPeer || forwarded))
            throw new ConnectionProblem(400, "SECURE_TRANSPORT_REQUIRED", "Use HTTPS or the direct loopback API before submitting connection credentials.");
    }
}
