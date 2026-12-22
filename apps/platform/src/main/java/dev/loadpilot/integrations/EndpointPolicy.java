package dev.loadpilot.integrations;

import java.net.InetAddress;
import java.net.URI;
import java.net.UnknownHostException;
import java.util.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
public class EndpointPolicy {
    private final Set<String> origins;
    private final Set<String> addresses;
    public EndpointPolicy(@Value("${platform.connections.allowed-origins:}") String origins,
                          @Value("${platform.connections.allowed-addresses:}") String addresses) {
        this.origins = new TreeSet<>();
        for (String item : split(origins)) this.origins.add(configuredOrigin(item));
        this.addresses = new HashSet<>();
        for (String ip : split(addresses)) {
            try {
                if (!ip.matches("[0-9.]+") && !ip.contains(":")) throw new IllegalArgumentException();
                this.addresses.add(InetAddress.getByName(ip).getHostAddress());
            } catch (UnknownHostException | IllegalArgumentException invalid) {
                throw new IllegalArgumentException("Invalid connection address allowlist");
            }
        }
    }
    private Set<String> split(String value) {
        Set<String> result = new TreeSet<>();
        for (String item : value.split(",")) if (!item.isBlank()) result.add(item.trim());
        return result;
    }
    /** Scheme and host are case-insensitive and the default port is implied, exactly as browsers write an origin. */
    static String origin(URI uri) {
        String scheme = String.valueOf(uri.getScheme()).toLowerCase(Locale.ROOT);
        if (uri.getHost() == null) return scheme + "://" + uri.getRawAuthority();
        int port = uri.getPort();
        boolean implied = port == -1 || ("https".equals(scheme) && port == 443) || ("http".equals(scheme) && port == 80);
        return scheme + "://" + uri.getHost().toLowerCase(Locale.ROOT) + (implied ? "" : ":" + port);
    }
    /** An entry that is more than a plain origin stays as written, so it never approves a wider scope. */
    private static String configuredOrigin(String item) {
        try {
            URI uri = URI.create(item);
            boolean plain = uri.getHost() != null && uri.getUserInfo() == null && uri.getRawQuery() == null
                    && uri.getRawFragment() == null && (uri.getRawPath() == null || uri.getRawPath().isEmpty());
            return plain ? origin(uri) : item;
        } catch (IllegalArgumentException invalid) { return item; }
    }
    public Set<String> origins() { return Collections.unmodifiableSet(origins); }
    public URI validate(String value, boolean requireTls) {
        try {
            URI uri = URI.create(value);
            if (uri.getHost() == null || uri.getUserInfo() != null || uri.getRawQuery() != null || uri.getRawFragment() != null
                    || uri.getPort() == 0 || uri.getPort() > 65535
                    || !("https".equalsIgnoreCase(uri.getScheme()) || (!requireTls && "http".equalsIgnoreCase(uri.getScheme()))))
                throw ConnectionProblem.invalid();
            if (!origins.contains(origin(uri))) throw denied();
            return uri;
        } catch (IllegalArgumentException invalid) { throw ConnectionProblem.invalid(); }
    }
    public List<InetAddress> resolve(String host) throws UnknownHostException {
        return check(Arrays.asList(InetAddress.getAllByName(host)));
    }
    // Public for deterministic policy tests; all DNS results must be allowed, not just the first.
    public List<InetAddress> check(List<InetAddress> resolved) {
        if (resolved.isEmpty()) throw denied();
        for (InetAddress ip : resolved)
            if (ip.isAnyLocalAddress() || ip.isMulticastAddress() || ip.isLinkLocalAddress()
                    || !addresses.contains(ip.getHostAddress())) throw denied();
        return List.copyOf(resolved);
    }
    private ConnectionProblem denied() { return new ConnectionProblem(403, "DESTINATION_DENIED", "This destination is not allowed. Ask the platform operator to allow its origin and resolved addresses."); }
}
