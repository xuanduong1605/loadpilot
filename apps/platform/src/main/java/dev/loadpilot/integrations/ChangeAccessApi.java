package dev.loadpilot.integrations;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import java.security.Principal;
import java.util.UUID;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/integrations/targets/{id}/change-access")
public class ChangeAccessApi {
    /** The cluster address comes from the saved connection, so only the token is accepted. */
    public record Input(@Min(0) long version, @Min(1) long targetRevision,
                        @NotBlank @Size(max = 8192) @Pattern(regexp = "[A-Za-z0-9._~+/=\\-]+") String token) {
        @Override public String toString() { return "Input[credentials=redacted]"; }
    }

    private final ChangeAccess access;

    public ChangeAccessApi(ChangeAccess access) { this.access = access; }

    @GetMapping ChangeAccess.View view(@PathVariable UUID id) { return access.view(id); }

    @PutMapping ChangeAccess.View save(@PathVariable UUID id, @Valid @RequestBody Input input, Principal actor, HttpServletRequest request) {
        TransportGuards.requireSecureTransport(request);
        return access.save(id, input, actor.getName());
    }

    @PostMapping("/check") ChangeAccess.View check(@PathVariable UUID id) { return access.check(id); }

    @DeleteMapping ChangeAccess.View remove(@PathVariable UUID id, Principal actor) { return access.remove(id, actor.getName()); }
}
