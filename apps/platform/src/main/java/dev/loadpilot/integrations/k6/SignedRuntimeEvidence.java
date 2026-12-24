package dev.loadpilot.integrations.k6;

import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.security.*;
import java.security.spec.X509EncodedKeySpec;
import java.time.*;
import java.util.*;
import static java.nio.file.StandardOpenOption.*;

/** Verifies an operator-trusted probe issuer, not an operator's policy declaration or a browser assertion. */
public final class SignedRuntimeEvidence {
    public static final String VERSION="runtime-probe-evidence-v2";
    public static final int MAX_TRUSTED_KEYS = 8;
    public static final int MAX_KEYS_BYTES = 16384;
    public record KeyValidation(boolean valid, String code, String message, int keyCount, List<String> keyIds) {}
    public record Envelope(String keyId,String payload,String signature) {}
    public record NodeProbe(String name,String uid,String imageId,String artifactSha256,
                            Instant controllerBefore,Instant controllerAfter,long workerEpochMillis,
                            int allowedRequests,int baselineBeforeRequests,int baselineAfterRequests,int blockedRequests,int blockedResponses,
                            int requestTimeoutMs,long timeoutElapsedMs,int timeoutCount,
                            int lateGuardExitCode,int expiredGuardExitCode,int validIterations,int rejectedIterations,
                            int podDeadlineSeconds,int terminationGraceSeconds,Instant deadlineStartedAt,Instant deadlineFinishedAt,
                            String deadlineReason,int deadlineExitCode) {}
    public record Report(String version,UUID verificationId,String profileSha256,String stateSha256,
                         Instant issuedAt,Instant validUntil,List<NodeProbe> nodes) {}
    public record Verified(Report report,String sha256) {}
    private final ObjectMapper json;
    private final Path directory;
    private final Map<String,PublicKey> keys;
    private final int maximumValiditySeconds;

    public SignedRuntimeEvidence(String directory,String keysJson,ObjectMapper json) {
        this(directory,keysJson,json,900);
    }
    public SignedRuntimeEvidence(String directory,String keysJson,ObjectMapper json,int maximumValiditySeconds) {
        if(maximumValiditySeconds<1 || maximumValiditySeconds>604800)throw new IllegalArgumentException("Runtime evidence validity must be explicitly bounded to1..604800 seconds.");this.maximumValiditySeconds=maximumValiditySeconds;
        this.json=json.copy().enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
                .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
                .enable(DeserializationFeature.FAIL_ON_NULL_FOR_PRIMITIVES).disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT)
                .disable(MapperFeature.ALLOW_COERCION_OF_SCALARS);
        if((directory==null || directory.isBlank()) && (keysJson==null || keysJson.isBlank())){this.directory=null;keys=Map.of();return;}
        if(directory==null || directory.isBlank())
            throw new IllegalArgumentException("Runtime evidence requires a non-blank receipt directory when trusted Ed25519 public keys are configured.");
        var parsed = parseTrustedKeys(keysJson, this.json);
        if (!parsed.validation().valid()) {
            throw new IllegalArgumentException(parsed.validation().message());
        }
        try {
            this.directory=Path.of(directory).toAbsolutePath().normalize();
        } catch (Exception invalid) {
            throw new IllegalArgumentException("Runtime evidence receipt directory path is invalid.");
        }
        this.keys = parsed.keys();
    }

    private record ParsedKeys(KeyValidation validation, Map<String, PublicKey> keys) {}

    public static KeyValidation validateKeysJson(String keysJson, ObjectMapper mapper) {
        ObjectMapper strict = mapper.copy().enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
                .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
                .enable(DeserializationFeature.FAIL_ON_NULL_FOR_PRIMITIVES).disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT)
                .disable(MapperFeature.ALLOW_COERCION_OF_SCALARS);
        return parseTrustedKeys(keysJson, strict).validation();
    }

    private static ParsedKeys parseTrustedKeys(String keysJson, ObjectMapper strictJson) {
        if (keysJson == null || keysJson.isBlank()) {
            return new ParsedKeys(new KeyValidation(false, "KEYS_EMPTY",
                    "Runtime evidence requires trusted Ed25519 public keys JSON.", 0, List.of()), Map.of());
        }
        if (keysJson.getBytes(StandardCharsets.UTF_8).length > MAX_KEYS_BYTES) {
            return new ParsedKeys(new KeyValidation(false, "KEYS_TOO_LARGE",
                    "Trusted Ed25519 public keys JSON exceeds the " + MAX_KEYS_BYTES + "-byte limit.", 0, List.of()), Map.of());
        }
        JsonNode values;
        try {
            values = strictJson.readTree(keysJson);
        } catch (Exception invalid) {
            return new ParsedKeys(new KeyValidation(false, "KEYS_INVALID_JSON",
                    "Trusted Ed25519 public keys JSON is malformed or contains duplicate keys.", 0, List.of()), Map.of());
        }
        if (!values.isObject()) {
            return new ParsedKeys(new KeyValidation(false, "KEYS_INVALID_JSON",
                    "Trusted Ed25519 public keys must be a JSON object mapping key IDs to Base64 public keys.", 0, List.of()), Map.of());
        }
        int count = values.size();
        if (count == 0) {
            return new ParsedKeys(new KeyValidation(false, "KEYS_EMPTY_MAP",
                    "Trusted Ed25519 public keys map cannot be empty.", 0, List.of()), Map.of());
        }
        if (count > MAX_TRUSTED_KEYS) {
            return new ParsedKeys(new KeyValidation(false, "KEY_COUNT_EXCEEDED",
                    "Trusted Ed25519 public keys map has " + count + " entries; maximum allowed is " + MAX_TRUSTED_KEYS
                            + ". Retire unused or expired temporary signers before adding another key.",
                    count, List.of()), Map.of());
        }
        Map<String, PublicKey> parsed = new HashMap<>();
        List<String> ids = new ArrayList<>();
        for (var entry : values.properties()) {
            String keyId = entry.getKey();
            if (!keyId.matches("[A-Za-z0-9_-]{1,64}")) {
                return new ParsedKeys(new KeyValidation(false, "KEY_ID_INVALID",
                        "Trusted signer key ID is invalid; use 1-64 characters matching [A-Za-z0-9_-].", count, List.of()), Map.of());
            }
            if (!entry.getValue().isTextual() || entry.getValue().asText().isBlank()) {
                return new ParsedKeys(new KeyValidation(false, "KEY_ENCODING_INVALID",
                        "Trusted signer key '" + keyId + "' must be a Base64-encoded X.509 Ed25519 public key string.", count, List.of()), Map.of());
            }
            try {
                byte[] decoded = Base64.getDecoder().decode(entry.getValue().asText());
                var key = KeyFactory.getInstance("Ed25519").generatePublic(new X509EncodedKeySpec(decoded));
                parsed.put(keyId, key);
                ids.add(keyId);
            } catch (Exception invalidKey) {
                return new ParsedKeys(new KeyValidation(false, "KEY_ENCODING_INVALID",
                        "Trusted signer key '" + keyId + "' is not a valid Base64-encoded X.509 Ed25519 public key.", count, List.of()), Map.of());
            }
        }
        ids.sort(String::compareTo);
        return new ParsedKeys(new KeyValidation(true, "VALID", "Trusted Ed25519 public keys are valid.", ids.size(), List.copyOf(ids)), Map.copyOf(parsed));
    }
    public boolean configured(){return directory!=null && !keys.isEmpty();}
    public Path directory(){return directory;}
    public static PublicKey parseEd25519PublicKey(String base64Spki) {
        if (base64Spki == null || base64Spki.isBlank() || base64Spki.length() > 512) {
            throw new IllegalArgumentException("Public key must be a Base64-encoded X.509 SPKI Ed25519 public key.");
        }
        try {
            byte[] decoded = Base64.getDecoder().decode(base64Spki.trim());
            return KeyFactory.getInstance("Ed25519").generatePublic(new X509EncodedKeySpec(decoded));
        } catch (Exception invalid) {
            throw new IllegalArgumentException("Public key is not a valid Base64-encoded X.509 SPKI Ed25519 public key.");
        }
    }
    boolean acceptsIssuer(String id,PublicKey key,Path output){return configured() && directory.equals(output.toAbsolutePath().normalize()) && keys.containsKey(id) && Arrays.equals(keys.get(id).getEncoded(),key.getEncoded());}
    public Verified load(K6PlanEnvelope.Prepared plan,Instant now) {
        try {
            if(!configured())throw new RuntimeAdmission.Rejection("UNCONFIGURED","Runtime admission verifier is not configured.");
            String profile=profile(plan,json);
            Path root=directory.toRealPath(),file=root.resolve(profile+".json");
            if(Files.isSymbolicLink(file) || !Files.isRegularFile(file,LinkOption.NOFOLLOW_LINKS) || !file.toRealPath().getParent().equals(root))
                throw new RuntimeAdmission.Rejection("MISSING","Signed runtime probe receipt is missing for this execution profile.");
            byte[] bytes;
            try(var input=Files.newInputStream(file)){bytes=input.readNBytes(131073);}
            return verifyEnvelope(plan,bytes,now);
        }catch(RuntimeAdmission.Rejection rejected){throw rejected;}
        catch(Exception invalid){throw denied();}
    }
    /** Non-mutating preflight check for UI readiness before Start is enabled. Distinguishes MISSING, EXPIRED, VALIDITY_TOO_SHORT, SIGNATURE_INVALID, and POLICY_MISMATCH. */
    public RuntimeAdmission.Preflight preflight(K6PlanEnvelope.Prepared plan, Instant now) {
        if (!configured()) {
            return new RuntimeAdmission.Preflight(false, "Runtime admission verifier is not configured.", null, null, null, "UNCONFIGURED", null);
        }
        String profile;
        Instant deadline = null;
        try {
            profile = profile(plan, json);
            var body = json.readTree(plan.canonicalJson());
            String deadlineText = body.path("deadlineAt").asText("");
            if (!deadlineText.isBlank()) deadline = Instant.parse(deadlineText);
        } catch (RuntimeException invalid) {
            return new RuntimeAdmission.Preflight(false, "Execution plan could not be matched to a runtime admission profile.", null, null, null, "POLICY_MISMATCH", null);
        } catch (Exception invalid) {
            return new RuntimeAdmission.Preflight(false, "Execution plan could not be matched to a runtime admission profile.", null, null, null, "POLICY_MISMATCH", null);
        }
        try {
            Path root = directory.toRealPath();
            Path file = root.resolve(profile + ".json");
            if (Files.isSymbolicLink(file) || !Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS) || !file.toRealPath().getParent().equals(root)) {
                return new RuntimeAdmission.Preflight(false,
                        "Signed runtime probe receipt is missing for execution profile " + profile.substring(0, 12)
                                + "…. Run and publish signed probes for this profile before starting.",
                        profile, null, null, "MISSING", deadline);
            }
            byte[] bytes;
            try (var input = Files.newInputStream(file)) { bytes = input.readNBytes(131073); }
            if (bytes.length > 131072) {
                return new RuntimeAdmission.Preflight(false, "Signed runtime probe receipt exceeds maximum size.", profile, null, null, "POLICY_MISMATCH", deadline);
            }
            Envelope envelope;
            try {
                envelope = json.readValue(bytes, Envelope.class);
            } catch (Exception badJson) {
                return new RuntimeAdmission.Preflight(false, "Signed runtime probe receipt is malformed.", profile, null, null, "SIGNATURE_INVALID", deadline);
            }
            var key = keys.get(envelope.keyId());
            if (key == null) {
                return new RuntimeAdmission.Preflight(false, "Signed runtime probe receipt uses an untrusted signing key.", profile, null, null, "SIGNATURE_INVALID", deadline);
            }
            byte[] payload = Base64.getDecoder().decode(envelope.payload());
            byte[] signature = Base64.getDecoder().decode(envelope.signature());
            if (payload.length > 65536 || signature.length != 64) {
                return new RuntimeAdmission.Preflight(false, "Signed runtime probe receipt signature envelope is invalid.", profile, null, null, "SIGNATURE_INVALID", deadline);
            }
            var verifier = Signature.getInstance("Ed25519");
            verifier.initVerify(key);
            verifier.update(payload);
            if (!verifier.verify(signature)) {
                return new RuntimeAdmission.Preflight(false, "Signed runtime probe receipt failed Ed25519 signature verification.", profile, null, null, "SIGNATURE_INVALID", deadline);
            }
            var report = json.readValue(payload, Report.class);
            if (deadline == null) {
                var body = json.readTree(plan.canonicalJson());
                deadline = Instant.parse(body.path("deadlineAt").asText());
            }
            if (report.validUntil() != null && !report.validUntil().isAfter(now)) {
                return new RuntimeAdmission.Preflight(false,
                        "Signed runtime probe receipt expired at " + report.validUntil() + " UTC. Publish fresh signed probes.",
                        profile, report.validUntil(), report.nodes() == null ? null : report.nodes().size(), "EXPIRED", deadline);
            }
            if (report.validUntil() != null && deadline.isAfter(report.validUntil())) {
                return new RuntimeAdmission.Preflight(false,
                        "Signed runtime probe receipt is still valid until " + report.validUntil()
                                + " UTC, but that is before this run's budget deadline (" + deadline
                                + " UTC). Publish fresh signed probes before starting.",
                        profile, report.validUntil(), report.nodes() == null ? null : report.nodes().size(), "VALIDITY_TOO_SHORT", deadline);
            }
            validate(plan, profile, report, now);
            return new RuntimeAdmission.Preflight(true,
                    "Signed runtime evidence verified across " + report.nodes().size() + " node(s) until " + report.validUntil() + " UTC.",
                    profile, report.validUntil(), report.nodes().size(), null, deadline);
        } catch (Exception invalid) {
            return new RuntimeAdmission.Preflight(false,
                    "Signed runtime probe receipt for execution profile " + profile.substring(0, 12)
                            + "… failed policy or node bounds checks. Publish fresh signed probes.",
                    profile, null, null, "POLICY_MISMATCH", deadline);
        }
    }
    /** Same consumer validation before an operator issuer atomically publishes a report. */
    public Verified verifyEnvelope(K6PlanEnvelope.Prepared plan,byte[] bytes,Instant now) {
        try {
            if(!configured() || bytes==null || bytes.length>131072)throw denied();String profile=profile(plan,json);
            Envelope envelope;
            try{envelope=json.readValue(bytes,Envelope.class);}catch(Exception badJson){throw new RuntimeAdmission.Rejection("SIGNATURE_INVALID","Signed runtime probe receipt is malformed.");}
            var key=keys.get(envelope.keyId());if(key==null)throw new RuntimeAdmission.Rejection("SIGNATURE_INVALID","Signed runtime probe receipt uses an untrusted signing key.");
            return verifyEnvelopePayload(plan, profile, envelope, key, now);
        }catch(RuntimeAdmission.Rejection rejected){throw rejected;}
        catch(Exception invalid){throw denied();}
    }
    /** Validates a receipt strictly against one enrolled worker's keyId and public key. */
    public Verified verifyEnvelopeWithKey(K6PlanEnvelope.Prepared plan, byte[] bytes, String expectedKeyId, PublicKey expectedKey, Instant now) {
        try {
            if (bytes == null || bytes.length == 0 || bytes.length > 131072 || expectedKeyId == null || expectedKey == null) throw denied();
            String profile = profile(plan, json);
            Envelope envelope;
            try {
                envelope = json.readValue(bytes, Envelope.class);
            } catch (Exception badJson) {
                throw new RuntimeAdmission.Rejection("SIGNATURE_INVALID", "Signed runtime probe receipt is malformed.");
            }
            if (!expectedKeyId.equals(envelope.keyId())) {
                throw new RuntimeAdmission.Rejection("SIGNATURE_INVALID", "Signed runtime probe receipt keyId does not match the enrolled worker.");
            }
            return verifyEnvelopePayload(plan, profile, envelope, expectedKey, now);
        } catch (RuntimeAdmission.Rejection rejected) {
            throw rejected;
        } catch (Exception invalid) {
            throw denied();
        }
    }
    private Verified verifyEnvelopePayload(K6PlanEnvelope.Prepared plan, String profile, Envelope envelope, PublicKey key, Instant now) throws Exception {
        byte[] payload = Base64.getDecoder().decode(envelope.payload());
        byte[] signature = Base64.getDecoder().decode(envelope.signature());
        if (payload.length > 65536 || signature.length != 64) {
            throw new RuntimeAdmission.Rejection("SIGNATURE_INVALID", "Signed runtime probe receipt signature envelope is invalid.");
        }
        var verifier = Signature.getInstance("Ed25519");
        verifier.initVerify(key);
        verifier.update(payload);
        if (!verifier.verify(signature)) {
            throw new RuntimeAdmission.Rejection("SIGNATURE_INVALID", "Signed runtime probe receipt failed Ed25519 signature verification.");
        }
        var report = json.readValue(payload, Report.class);
        validate(plan, profile, report, now);
        return new Verified(report, HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(payload)));
    }
    /**
     * Atomically installs a verified receipt envelope under the same lock used by RuntimeProbeIssuer.
     * Compare-and-sets so an older or stale receipt never overwrites a newer valid receipt.
     * Returns true when installed or idempotently identical; false if a newer valid receipt already exists.
     */
    public boolean publishVerifiedEnvelope(String profileSha256, byte[] bytes, Instant newValidUntil) {
        if (directory == null || !sha(profileSha256) || bytes == null || bytes.length == 0 || bytes.length > 131072 || newValidUntil == null) {
            throw denied();
        }
        try {
            Files.createDirectories(directory);
            if (Files.isSymbolicLink(directory)) throw denied();
            Path root = directory.toRealPath();
            synchronized (RuntimeProbeIssuer.class) {
                Path lock = root.resolve(".publish.lock");
                if (Files.isSymbolicLink(lock)) throw denied();
                try (var channel = FileChannel.open(lock, CREATE, WRITE, LinkOption.NOFOLLOW_LINKS);
                     var ignoredLock = channel.lock()) {
                    Path path = root.resolve(profileSha256 + ".json");
                    if (Files.exists(path, LinkOption.NOFOLLOW_LINKS)) {
                        if (Files.isSymbolicLink(path) || !Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)) throw denied();
                        byte[] current;
                        try (var input = Files.newInputStream(path, LinkOption.NOFOLLOW_LINKS)) {
                            current = input.readNBytes(131073);
                        }
                        if (Arrays.equals(current, bytes)) return true;
                        Instant existingValidUntil = readValidUntilIfTrusted(current);
                        if (existingValidUntil != null && !newValidUntil.isAfter(existingValidUntil)) {
                            return false;
                        }
                    }
                    Path temporary = Files.createTempFile(root, ".pending-report-", ".tmp");
                    try {
                        try (var out = FileChannel.open(temporary, WRITE, LinkOption.NOFOLLOW_LINKS)) {
                            var buffer = ByteBuffer.wrap(bytes);
                            while (buffer.hasRemaining()) out.write(buffer);
                            out.force(true);
                        }
                        Files.move(temporary, path, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
                    } finally {
                        Files.deleteIfExists(temporary);
                    }
                    return true;
                }
            }
        } catch (RuntimeException ex) {
            throw ex;
        } catch (Exception io) {
            throw new IllegalStateException("Failed to publish verified runtime probe receipt.", io);
        }
    }
    private Instant readValidUntilIfTrusted(byte[] bytes) {
        if (bytes == null || bytes.length == 0 || bytes.length > 131072) return null;
        try {
            Envelope env = json.readValue(bytes, Envelope.class);
            PublicKey key = keys.get(env.keyId());
            if (key == null) return null;
            byte[] payload = Base64.getDecoder().decode(env.payload());
            byte[] sig = Base64.getDecoder().decode(env.signature());
            if (payload.length > 65536 || sig.length != 64) return null;
            var verifier = Signature.getInstance("Ed25519");
            verifier.initVerify(key);
            verifier.update(payload);
            if (!verifier.verify(sig)) return null;
            Report report = json.readValue(payload, Report.class);
            return report.validUntil();
        } catch (Exception ignored) {
            return null;
        }
    }
    private void validate(K6PlanEnvelope.Prepared plan,String profile,Report r,Instant now) throws Exception {
        var body=json.readTree(plan.canonicalJson());Instant deadline=Instant.parse(body.path("deadlineAt").asText());
        if(r.validUntil()!=null && !r.validUntil().isAfter(now))throw new RuntimeAdmission.Rejection("EXPIRED","Signed runtime probe receipt expired.");
        if(r.validUntil()!=null && deadline.isAfter(r.validUntil()))throw new RuntimeAdmission.Rejection("VALIDITY_TOO_SHORT","Signed runtime probe receipt does not cover the run budget deadline.");
        if(!VERSION.equals(r.version()) || r.verificationId()==null || !profile.equals(r.profileSha256()) || !sha(r.stateSha256())
                || r.issuedAt()==null || r.validUntil()==null || r.issuedAt().isAfter(now)
                || !r.validUntil().isAfter(r.issuedAt()) || r.validUntil().isAfter(r.issuedAt().plusSeconds(maximumValiditySeconds))
                || r.nodes()==null || r.nodes().isEmpty() || r.nodes().size()>32)throw new RuntimeAdmission.Rejection("POLICY_MISMATCH","Signed runtime probe receipt failed policy checks.");
        var spec=body.path("job").path("spec").path("template").path("spec");
        int timeout=body.path("requiredSourcePolicy").path("requestTimeoutMs").asInt(-1);
        int podDeadline=spec.path("activeDeadlineSeconds").asInt(-1),grace=spec.path("terminationGracePeriodSeconds").asInt(-1);
        String image=body.path("policy").path("imageDigest").asText(),digest=image.substring(image.lastIndexOf('@')+1);
        Set<String> names=new HashSet<>(),uids=new HashSet<>();
        for(var p:r.nodes()){
            if(p==null || !name(p.name()) || !uid(p.uid()) || !names.add(p.name()) || !uids.add(p.uid()) || !sha(p.artifactSha256())
                    || p.imageId()==null || !(p.imageId().equals(digest) || p.imageId().endsWith("@"+digest))
                    || p.controllerBefore()==null || p.controllerAfter()==null || p.controllerBefore().isBefore(r.issuedAt().minusSeconds(300))
                    || p.controllerAfter().isAfter(r.issuedAt()) || p.controllerAfter().isBefore(p.controllerBefore())
                    || Duration.between(p.controllerBefore(),p.controllerAfter()).toMillis()>2000
                    || p.workerEpochMillis()<p.controllerBefore().toEpochMilli()-1000 || p.workerEpochMillis()>p.controllerAfter().toEpochMilli()+1000
                    || p.allowedRequests()<3 || p.baselineBeforeRequests()<3 || p.baselineAfterRequests()<3 || p.blockedRequests()<3 || p.blockedResponses()!=0
                    || timeout<1 || p.requestTimeoutMs()!=timeout || p.timeoutCount()<3 || p.timeoutElapsedMs()<Math.max(1,timeout-250L) || p.timeoutElapsedMs()>timeout+1000L
                    || p.lateGuardExitCode()!=108 || p.expiredGuardExitCode()!=108 || p.validIterations()!=1 || p.rejectedIterations()!=0
                    || podDeadline<1 || grace<0 || p.podDeadlineSeconds()!=podDeadline || p.terminationGraceSeconds()!=grace
                    || p.deadlineStartedAt()==null || p.deadlineFinishedAt()==null || p.deadlineStartedAt().isBefore(r.issuedAt().minusSeconds(300+podDeadline+grace))
                    || p.deadlineFinishedAt().isAfter(r.issuedAt()) || !p.deadlineFinishedAt().isAfter(p.deadlineStartedAt())
                    || Duration.between(p.deadlineStartedAt(),p.deadlineFinishedAt()).toMillis()<(podDeadline*1000L)
                    || Duration.between(p.deadlineStartedAt(),p.deadlineFinishedAt()).toMillis()>(podDeadline+grace)*1000L
                    || !"DeadlineExceeded".equals(p.deadlineReason()) || p.deadlineExitCode()<0 || p.deadlineExitCode()>255)throw denied();
        }
    }
    /** Stable safety profile: omit only generated resource names and per-run trace selector values. */
    public static String profile(K6PlanEnvelope.Prepared plan,ObjectMapper mapper) {
        try {
            if(plan==null || plan.canonicalJson()==null || plan.canonicalJson().getBytes(StandardCharsets.UTF_8).length>524288 || !K6PlanEnvelope.hash(plan.canonicalJson()).equals(plan.sha256()))throw denied();
            var json=mapper.copy().enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION).enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).enable(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS);
            var body=json.readTree(plan.canonicalJson());
            if(!"job-planner-v7".equals(body.path("plannerVersion").asText()) || !"k6-execution-plan-v2".equals(body.path("schemaVersion").asText())
                    || !ExecutionSourcePolicy.VERSION.equals(body.path("requiredSourcePolicy").path("version").asText())
                    || !K6RuntimeGuard.VERSION.equals(body.path("workerClock").path("version").asText()))throw denied();
            var job=body.path("job").path("spec").deepCopy();
            ((ObjectNode)job.path("template")).remove("metadata");
            for(var volume:job.path("template").path("spec").path("volumes"))if(volume.has("configMap"))((ObjectNode)volume.path("configMap")).put("name","<reviewed-input>");
            var network=body.path("network").path("spec").deepCopy();
            var labels=(ObjectNode)network.path("podSelector").path("matchLabels");
            for(String key:List.of("loadpilot.dev/run","loadpilot.dev/attempt","loadpilot.dev/shard"))if(labels.has(key))labels.put(key,"<trace>");
            var clock=body.path("workerClock").deepCopy();((ObjectNode)clock).remove("submissionStartedAt");
            var values=new TreeMap<String,Object>();
            for(String key:List.of("clusterBinding","policy","destination","requiredSourcePolicy","maximumSeconds"))values.put(key,body.path(key));
            // The kept result groups do not change what the worker may do.
            var options=body.path("options").deepCopy();if(options.isObject())((ObjectNode)options).remove("thresholds");values.put("options",options);
            values.put("jobSpec",job);values.put("networkSpec",network);values.put("workerClock",clock);values.put("plannerVersion",body.path("plannerVersion"));
            return K6PlanEnvelope.hash(json.writeValueAsString(json.convertValue(values,Object.class)));
        }catch(Exception invalid){throw denied();}
    }
    static boolean sha(String value){return value!=null && value.matches("[a-f0-9]{64}");}
    static boolean name(String value){return value!=null && value.length()<=63 && value.matches("[a-z0-9](?:[a-z0-9-]*[a-z0-9])?");}
    static boolean uid(String value){return value!=null && value.matches("[A-Za-z0-9._:-]{1,128}");}
    static IllegalStateException denied(){return new IllegalStateException("Runtime probe evidence is unavailable or no longer matches the execution plan.");}
}
