package dev.loadpilot.shared;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;

/** Lowercase hexadecimal SHA-256, the form stored with every snapshot, plan, result and verdict. */
public final class Sha256 {
    private Sha256() {}

    public static String hex(String text) { return hex(text.getBytes(StandardCharsets.UTF_8)); }

    public static String hex(byte[] bytes) {
        try { return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)); }
        catch (NoSuchAlgorithmException impossible) { throw new IllegalStateException(impossible); }
    }
}
