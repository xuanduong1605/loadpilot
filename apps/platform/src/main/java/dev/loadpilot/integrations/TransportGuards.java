package dev.loadpilot.integrations;

import jakarta.servlet.http.HttpServletRequest;
import java.util.Set;

/** Shared transport guard for endpoints accepting credentials or private connection configuration. */
public final class TransportGuards {
    private static final Set<String> LOOPBACK_HOSTS = Set.of("localhost", "127.0.0.1", "[::1]", "::1");
    private static final Set<String> LOOPBACK_PEERS = Set.of("127.0.0.1", "0:0:0:0:0:0:0:1", "::1");

    private TransportGuards() {}

    public static boolean secureTransport(HttpServletRequest request) {
        boolean loopbackHost = LOOPBACK_HOSTS.contains(request.getServerName());
        boolean loopbackPeer = LOOPBACK_PEERS.contains(request.getRemoteAddr());
        // Tomcat can mark any request from a configured proxy address, including a direct local client.
        boolean forwarded = request.getHeader("Forwarded") != null || request.getHeader("X-Forwarded-For") != null
                || request.getHeader("X-Forwarded-Proto") != null || request.getHeader("X-Forwarded-Host") != null;
        return request.isSecure() || (loopbackHost && loopbackPeer && !forwarded);
    }

    public static void requireSecureTransport(HttpServletRequest request) {
        if (!secureTransport(request)) {
            throw new ConnectionProblem(400, "SECURE_TRANSPORT_REQUIRED",
                    "Use HTTPS or the direct loopback API before submitting connection credentials.");
        }
    }
}
