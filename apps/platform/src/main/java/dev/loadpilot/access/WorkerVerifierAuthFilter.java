package dev.loadpilot.access;

import dev.loadpilot.integrations.k6.RuntimeVerifierStore;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.List;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * Stateless bearer-token authentication filter strictly for /api/workers/runtime-verification/v1/**.
 * Authenticates the worker independently of any request-body workerId; never logs raw tokens.
 */
public final class WorkerVerifierAuthFilter extends OncePerRequestFilter {
    private final RuntimeVerifierStore verifiers;
    private final AccessResponses responses;

    public WorkerVerifierAuthFilter(RuntimeVerifierStore verifiers, AccessResponses responses) {
        this.verifiers = verifiers;
        this.responses = responses;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String header = request.getHeader("Authorization");
        if (verifiers == null || header == null || !header.regionMatches(true, 0, "Bearer ", 0, 7)) {
            responses.error(response, 401, "UNAUTHENTICATED", "Worker bearer authentication required.");
            return;
        }
        String token = header.substring(7).trim();
        var workerOpt = verifiers.authenticateBearer(token);
        if (workerOpt.isEmpty()) {
            responses.error(response, 401, "UNAUTHENTICATED", "Worker bearer credential is invalid or disabled.");
            return;
        }
        var worker = workerOpt.get();
        var auth = new UsernamePasswordAuthenticationToken(
                worker, null, List.of(new SimpleGrantedAuthority("ROLE_VERIFIER_WORKER")));
        var freshContext = SecurityContextHolder.createEmptyContext();
        freshContext.setAuthentication(auth);
        SecurityContextHolder.setContext(freshContext);
        try {
            chain.doFilter(request, response);
        } finally {
            SecurityContextHolder.clearContext();
        }
    }
}
