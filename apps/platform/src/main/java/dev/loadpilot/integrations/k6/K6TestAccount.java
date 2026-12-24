package dev.loadpilot.integrations.k6;

import io.kubernetes.client.openapi.models.*;
import java.util.*;

/**
 * Lets a script log in without Loadpilot ever holding the password. A person creates one Kubernetes Secret per
 * service next to the workers; Kubernetes mounts it into the worker, and the script reads it from "./account.js".
 * The saved plan contains only the Secret's name.
 */
public final class K6TestAccount {
    static final String FILE = "account.js", VOLUME = "account", DIRECTORY = "/account";
    private K6TestAccount() {}

    /** The execution policy accepts this import only as written, and only for request bodies. */
    public static boolean usedBy(String source) { return source.contains("./" + FILE); }

    /** The service ID is part of the name, so a script can only receive the account of the service it was reviewed for. */
    public static String secretName(UUID targetId) { return "loadpilot-account-" + targetId; }

    public static boolean mountedBy(com.fasterxml.jackson.databind.JsonNode plan) { return plan.path("files").path("data").has(FILE); }

    public static String missing(UUID targetId) {
        return "No request was sent. This script logs in, so check that the Secret " + secretName(targetId) + " exists in the worker namespace and has a username and a password.";
    }

    /** The values are read as data when k6 starts. A missing Secret gives empty values, which the guard rejects. */
    static String module() {
        return """
                const read = name => { try { return open('%s/' + name).replace(/\\r?\\n$/, ''); } catch (missing) { return ''; } };
                export const account = Object.freeze({ username: read('username'), password: read('password') });
                """.formatted(DIRECTORY);
    }

    static String prelude() { return "import { account as loadpilotAccount } from './" + FILE + "';\n"; }

    /** Runs before each iteration, so no request is sent without a complete account. */
    static String beforeIteration() {
        return "if (!loadpilotAccount.username || !loadpilotAccount.password) { platformExecution.test.abort('LOADPILOT_TEST_ACCOUNT_MISSING'); return; }\n  ";
    }

    static V1Volume volume(UUID targetId) {
        return new V1Volume().name(VOLUME).secret(new V1SecretVolumeSource().secretName(secretName(targetId)).defaultMode(0440).optional(true)
                .items(List.of(new V1KeyToPath().key("username").path("username"), new V1KeyToPath().key("password").path("password"))));
    }

    static V1VolumeMount mount() { return new V1VolumeMount().name(VOLUME).mountPath(DIRECTORY).readOnly(true); }

    /** Runtime checks run the platform's own code, which has no use for the account. */
    static void remove(V1PodSpec pod) {
        if (pod.getVolumes() != null) pod.setVolumes(pod.getVolumes().stream().filter(volume -> !VOLUME.equals(volume.getName())).toList());
        for (var container : pod.getContainers()) if (container.getVolumeMounts() != null)
            container.setVolumeMounts(container.getVolumeMounts().stream().filter(mount -> !VOLUME.equals(mount.getName())).toList());
    }
}
