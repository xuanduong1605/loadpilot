package dev.loadpilot.integrations;

public class ConnectionProblem extends RuntimeException {
    final int status;
    final String code;
    final Integer retryAfterSeconds;
    public ConnectionProblem(int status, String code, String message) { this(status, code, message, null); }
    public ConnectionProblem(int status, String code, String message, Integer retryAfterSeconds) {
        super(message); this.status = status; this.code = code; this.retryAfterSeconds = retryAfterSeconds;
    }
    public int status() { return status; }
    public String code() { return code; }
    public Integer retryAfterSeconds() { return retryAfterSeconds; }
    static ConnectionProblem busy() { return new ConnectionProblem(429, "INSPECTION_BUSY", "The platform is checking other systems. Try again shortly.", 2); }
    static ConnectionProblem invalid() { return new ConnectionProblem(400, "CONNECTION_INVALID", "Check connection fields and certificate authorities."); }
    static ConnectionProblem unavailable() { return new ConnectionProblem(503, "CONNECTION_UNAVAILABLE", "Connection credentials are unavailable. Ask the platform operator to check key configuration."); }
    static ConnectionProblem conflict() { return new ConnectionProblem(409, "CONNECTION_CONFLICT", "This system or connection changed. Reload it before saving."); }
}
