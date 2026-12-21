package dev.loadpilot.targets;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.time.Instant;
import java.util.UUID;

public record Target(UUID id, String name, String baseUrl, String environment, String namespace,
                     String deployment, String container, String credentialRef, String monitoringRef,
                     long revision, Instant createdAt, Instant updatedAt, Instant archivedAt,
                     @JsonInclude(JsonInclude.Include.NON_NULL) String monitoringServiceName,
                     @JsonInclude(JsonInclude.Include.NON_NULL) String monitoringServiceUid) {
    public Target(UUID id, String name, String baseUrl, String environment, String namespace,
                  String deployment, String container, String credentialRef, String monitoringRef,
                  long revision, Instant createdAt, Instant updatedAt, Instant archivedAt) {
        this(id, name, baseUrl, environment, namespace, deployment, container, credentialRef, monitoringRef,
                revision, createdAt, updatedAt, archivedAt, null, null);
    }
}
