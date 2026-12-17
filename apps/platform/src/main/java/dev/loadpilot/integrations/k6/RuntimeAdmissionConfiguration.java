package dev.loadpilot.integrations.k6;

import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.context.annotation.*;
import org.springframework.beans.factory.annotation.Value;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.time.Clock;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.charset.StandardCharsets;

/** No checkbox/configuration can claim selected-image/CNI/runtime certification. Supply a verified adapter. */
@Configuration(proxyBeanMethods=false)
public class RuntimeAdmissionConfiguration {
    @Bean @ConditionalOnMissingBean(RuntimeAdmission.class) RuntimeAdmission runtimeAdmission(
            @Value("${platform.execution.runtime-evidence-directory:}") String directory,
            @Value("${platform.execution.runtime-evidence-keys-json:}") String keys,
            @Value("${platform.execution.runtime-evidence-keys-file:}") String file,
            @Value("${platform.execution.runtime-cni-namespace:}") String cniNamespace,
            @Value("${platform.execution.runtime-cni-daemonset:}") String cniDaemonset,
            @Value("${platform.execution.runtime-evidence-max-validity-seconds:900}") int maximumValiditySeconds,
            ObjectMapper json,ExecutionClusterClients clients) {
        if (!file.isBlank()) {
            Path path = Path.of(file);
            if (!keys.isBlank() || !path.isAbsolute() || directory.isBlank()
                    || path.normalize().startsWith(Path.of(directory).toAbsolutePath().normalize()))
                throw new IllegalArgumentException("Use one trusted key source outside the receipt directory.");
            var state = new KubernetesRuntimeState(clients, json, cniNamespace, cniDaemonset);
            return new SignedRuntimeAdmission(() -> {
                // Only reload operator-provisioned public keys. Never retain stale trust on error.
                try {
                    if (!Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)
                            || !path.toRealPath().equals(path.normalize())) return null;
                    try (var input = Files.newInputStream(path, LinkOption.NOFOLLOW_LINKS)) {
                        byte[] bytes = input.readNBytes(16385);
                        if (bytes.length > 16384) return null;
                        return new SignedRuntimeEvidence(directory, new String(bytes, StandardCharsets.UTF_8), json, maximumValiditySeconds);
                    }
                } catch (IOException | RuntimeException invalid) {
                    return null;
                }
            }, state, Clock.systemUTC());
        }
        var evidence=new SignedRuntimeEvidence(directory,keys,json,maximumValiditySeconds);
        var state=evidence.configured()?new KubernetesRuntimeState(clients,json,cniNamespace,cniDaemonset):null;
        return new SignedRuntimeAdmission(evidence,state,Clock.systemUTC());
    }
}
