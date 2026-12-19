package dev.loadpilot.integrations.k6;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.time.Clock;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.TreeMap;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.context.annotation.*;

/** No checkbox/configuration can claim selected-image/CNI/runtime certification. Supply a verified adapter. */
@Configuration(proxyBeanMethods=false)
public class RuntimeAdmissionConfiguration {
    private static final Logger log = LoggerFactory.getLogger(RuntimeAdmissionConfiguration.class);
    private static final TypeReference<Map<String, String>> STRING_MAP = new TypeReference<>() {};

    @Autowired(required = false)
    private RuntimeVerifierStore enrolledVerifiers;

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
                    || path.normalize().startsWith(Path.of(directory).toAbsolutePath().normalize())) {
                log.error("runtime_admission_trust_invalid source=keys_file code=INVALID_KEY_SOURCE reason=Use one absolute trusted key file outside the receipt directory.");
                return new SignedRuntimeAdmission(
                        () -> SignedRuntimeAdmission.TrustLoad.failed("TRUST_CONFIG_INVALID",
                                "Runtime evidence trust configuration is invalid: use one absolute trusted key file outside the receipt directory."),
                        null, Clock.systemUTC(), true);
            }
            var state = new KubernetesRuntimeState(clients, json, cniNamespace, cniDaemonset);
            return new SignedRuntimeAdmission(() -> {
                // Only reload operator-provisioned public keys. Never retain stale trust on error.
                try {
                    if (Files.isSymbolicLink(path) || !Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)
                            || !path.toRealPath().equals(path.normalize())) {
                        log.warn("runtime_admission_keys_file_rejected code=KEY_FILE_UNSAFE");
                        return SignedRuntimeAdmission.TrustLoad.failed("TRUST_CONFIG_INVALID",
                                "Trusted Ed25519 key file is missing, is a symlink, or cannot be verified.");
                    }
                    byte[] bytes;
                    try (var input = Files.newInputStream(path, LinkOption.NOFOLLOW_LINKS)) {
                        bytes = input.readNBytes(SignedRuntimeEvidence.MAX_KEYS_BYTES + 1);
                    }
                    if (bytes.length > SignedRuntimeEvidence.MAX_KEYS_BYTES) {
                        log.warn("runtime_admission_keys_file_rejected code=KEYS_TOO_LARGE");
                        return SignedRuntimeAdmission.TrustLoad.failed("TRUST_CONFIG_INVALID",
                                "Trusted Ed25519 public keys file exceeds the " + SignedRuntimeEvidence.MAX_KEYS_BYTES + "-byte limit.");
                    }
                    String content = new String(bytes, StandardCharsets.UTF_8);
                    var validation = SignedRuntimeEvidence.validateKeysJson(content, json);
                    if (!validation.valid()) {
                        log.warn("runtime_admission_keys_file_rejected code={} key_count={}", validation.code(), validation.keyCount());
                        return SignedRuntimeAdmission.TrustLoad.failed("TRUST_CONFIG_INVALID", validation.message());
                    }
                    String mergedJson = mergeEnrolledKeys(content, json);
                    var mergedValidation = SignedRuntimeEvidence.validateKeysJson(mergedJson, json);
                    if (!mergedValidation.valid()) {
                        log.warn("runtime_admission_merged_keys_rejected code={} key_count={}", mergedValidation.code(), mergedValidation.keyCount());
                        return SignedRuntimeAdmission.TrustLoad.failed("TRUST_CONFIG_INVALID", mergedValidation.message());
                    }
                    return SignedRuntimeAdmission.TrustLoad.ok(new SignedRuntimeEvidence(directory, mergedJson, json, maximumValiditySeconds));
                } catch (IOException | RuntimeException invalid) {
                    log.warn("runtime_admission_keys_file_rejected code=KEY_FILE_UNREADABLE exception={}", invalid.getClass().getSimpleName());
                    return SignedRuntimeAdmission.TrustLoad.failed("TRUST_CONFIG_INVALID",
                            "Trusted Ed25519 key file could not be read or validated.");
                }
            }, state, Clock.systemUTC(), true);
        }
        if ((directory == null || directory.isBlank()) && (keys == null || keys.isBlank())) {
            var evidence = new SignedRuntimeEvidence(directory, keys, json, maximumValiditySeconds);
            return new SignedRuntimeAdmission(evidence, null, Clock.systemUTC());
        }
        if (keys == null || keys.isBlank()) {
            // Directory configured without static keys: load dynamically from enrolled runtime verifier workers.
            if (enrolledVerifiers == null) {
                return new SignedRuntimeAdmission(
                        () -> SignedRuntimeAdmission.TrustLoad.failed("TRUST_CONFIG_INVALID",
                                "Runtime evidence requires trusted Ed25519 public keys JSON."),
                        null, Clock.systemUTC(), true);
            }
            var state = new KubernetesRuntimeState(clients, json, cniNamespace, cniDaemonset);
            return new SignedRuntimeAdmission(() -> {
                try {
                    Map<String, String> enrolled = enrolledVerifiers.enabledTrustedKeys();
                    if (enrolled.isEmpty()) {
                        return SignedRuntimeAdmission.TrustLoad.failed("UNCONFIGURED",
                                "No trusted Ed25519 public keys or enrolled verifier workers are configured.");
                    }
                    String mergedJson = json.writeValueAsString(enrolled);
                    var validation = SignedRuntimeEvidence.validateKeysJson(mergedJson, json);
                    if (!validation.valid()) {
                        return SignedRuntimeAdmission.TrustLoad.failed("TRUST_CONFIG_INVALID", validation.message());
                    }
                    return SignedRuntimeAdmission.TrustLoad.ok(new SignedRuntimeEvidence(directory, mergedJson, json, maximumValiditySeconds));
                } catch (RuntimeException | IOException invalid) {
                    return SignedRuntimeAdmission.TrustLoad.failed("TRUST_CONFIG_INVALID",
                            "Enrolled runtime verifier public keys could not be loaded.");
                }
            }, state, Clock.systemUTC(), true);
        }
        try {
            var baseEvidence = new SignedRuntimeEvidence(directory, keys, json, maximumValiditySeconds);
            var state = baseEvidence.configured() ? new KubernetesRuntimeState(clients, json, cniNamespace, cniDaemonset) : null;
            if (enrolledVerifiers == null || !baseEvidence.configured()) {
                return new SignedRuntimeAdmission(baseEvidence, state, Clock.systemUTC());
            }
            return new SignedRuntimeAdmission(() -> {
                try {
                    String mergedJson = mergeEnrolledKeys(keys, json);
                    var mergedValidation = SignedRuntimeEvidence.validateKeysJson(mergedJson, json);
                    if (!mergedValidation.valid()) {
                        return SignedRuntimeAdmission.TrustLoad.failed("TRUST_CONFIG_INVALID", mergedValidation.message());
                    }
                    return SignedRuntimeAdmission.TrustLoad.ok(new SignedRuntimeEvidence(directory, mergedJson, json, maximumValiditySeconds));
                } catch (RuntimeException | IOException invalid) {
                    return SignedRuntimeAdmission.TrustLoad.failed("TRUST_CONFIG_INVALID",
                            "Trusted Ed25519 public keys could not be merged with enrolled workers.");
                }
            }, state, Clock.systemUTC(), true);
        } catch (IllegalArgumentException invalid) {
            // Fail closed on invalid trust configuration without crashing backend startup.
            log.error("runtime_admission_trust_invalid source=inline_json message={}", invalid.getMessage());
            String message = invalid.getMessage() != null ? invalid.getMessage() : "Runtime evidence trust configuration is invalid.";
            return new SignedRuntimeAdmission(
                    () -> SignedRuntimeAdmission.TrustLoad.failed("TRUST_CONFIG_INVALID", message),
                    null, Clock.systemUTC(), true);
        }
    }

    private String mergeEnrolledKeys(String baseJson, ObjectMapper json) throws IOException {
        if (enrolledVerifiers == null) return baseJson;
        Map<String, String> enrolled = enrolledVerifiers.enabledTrustedKeys();
        if (enrolled.isEmpty()) return baseJson;
        Map<String, String> merged = new TreeMap<>(json.readValue(baseJson, STRING_MAP));
        for (var entry : enrolled.entrySet()) {
            String existing = merged.putIfAbsent(entry.getKey(), entry.getValue());
            if (existing != null && !existing.equals(entry.getValue())) {
                throw new IllegalArgumentException(
                        "Enrolled verifier keyId '" + entry.getKey() + "' conflicts with an existing trusted public key.");
            }
        }
        return json.writeValueAsString(merged);
    }
}
