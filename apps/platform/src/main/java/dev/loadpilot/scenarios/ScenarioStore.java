package dev.loadpilot.scenarios;

import dev.loadpilot.audit.AuditLog;
import dev.loadpilot.shared.Sha256;
import java.nio.charset.StandardCharsets;
import java.time.OffsetDateTime;
import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ScenarioStore {
    public static class Problem extends RuntimeException {
        final int status;
        public Problem(int status, String message) { super(message); this.status = status; }
        public int status() { return status; }
    }
    private final JdbcTemplate db;
    public ScenarioStore(JdbcTemplate db) { this.db = db; }
    @Transactional(readOnly=true, isolation=Isolation.REPEATABLE_READ)
    public ScenarioApi.Page list(int offset, int limit) {
        if (offset < 0 || limit < 1 || limit > 100) throw new Problem(400, "Check scenario pagination.");
        return new ScenarioApi.Page(db.query(
                "SELECT s.id, s.name, s.latest_version, s.created_at, COALESCE((SELECT v.created_at FROM scenario_version v WHERE v.scenario_id=s.id AND v.version=s.latest_version), s.created_at) AS updated_at FROM scenario s ORDER BY updated_at DESC, s.id LIMIT ? OFFSET ?",
                (row, index) -> new ScenarioApi.Summary(
                        row.getObject("id", UUID.class),
                        row.getString("name"),
                        row.getInt("latest_version"),
                        row.getObject("created_at", OffsetDateTime.class),
                        row.getObject("updated_at", OffsetDateTime.class)),
                limit, offset),
                db.queryForObject("SELECT count(*) FROM scenario", Long.class), offset, limit);
    }
    public Optional<ScenarioApi.Version> latestApproved(UUID id) {
        return find("v.scenario_id=? AND " + APPROVED + " ORDER BY v.version DESC LIMIT 1", id);
    }
    public ScenarioApi.Version latest(UUID id) {
        return find("s.id=? AND v.version=s.latest_version", id).orElseThrow(() -> new Problem(404, "Scenario not found."));
    }
    public ScenarioApi.Version version(UUID id, int version) {
        return find("v.scenario_id=? AND v.version=?", id, version).orElseThrow(() -> new Problem(404, "Scenario version not found."));
    }
    private static final String APPROVED = "EXISTS(SELECT 1 FROM scenario_approval a WHERE a.scenario_id=v.scenario_id AND a.version=v.version AND a.sha256=v.sha256 AND a.policy_version='static-review-v1' AND a.parser_version='8.19.0')";
    private Optional<ScenarioApi.Version> find(String where, Object... parameters) {
        return db.query("SELECT v.*,s.name," + APPROVED + " AS approved FROM scenario_version v JOIN scenario s ON s.id=v.scenario_id WHERE " + where,
                (row, index) -> new ScenarioApi.Version(row.getObject("scenario_id", UUID.class), row.getString("name"), row.getInt("version"), row.getString("source"), row.getString("sha256"), row.getString("created_by"), row.getObject("created_at", OffsetDateTime.class), row.getBoolean("approved")), parameters)
                .stream().findFirst();
    }
    public record ApprovedVersion(ScenarioApi.Version script, UUID approvalId, UUID validationId, String policyVersion,
                                  String parserVersion, String approvedBy, OffsetDateTime approvedAt) {}
    public ApprovedVersion forReview(UUID id, int version) {
        var script = version(id, version);
        if (!script.approved()) throw new Problem(409, "Approve the exact saved script version before reviewing experiment inputs.");
        if (!Sha256.hex(script.source()).equals(script.sha256())) throw new Problem(409, "Saved script hash verification failed.");
        return db.query("SELECT * FROM scenario_approval WHERE scenario_id=? AND version=? AND sha256=? AND policy_version='static-review-v1' AND parser_version='8.19.0'",
                (row, index) -> new ApprovedVersion(script, row.getObject("id", UUID.class), row.getObject("validation_id", UUID.class), row.getString("policy_version"), row.getString("parser_version"), row.getString("approved_by"), row.getObject("approved_at", OffsetDateTime.class)), id, version, script.sha256())
                .stream().findFirst().orElseThrow(() -> new Problem(409, "Current script approval is unavailable."));
    }
    /** The name is a label: versions, hashes, approvals and experiment snapshots do not change. */
    @Transactional public ScenarioApi.Renamed rename(UUID id, String name, String actor) {
        String next = name.trim();
        if (next.codePoints().anyMatch(Character::isISOControl)) throw new Problem(400, "Remove line breaks and control characters from the script name.");
        if (db.update("UPDATE scenario SET name=? WHERE id=?", next, id) == 0) throw new Problem(404, "Scenario not found.");
        AuditLog.record(db, actor, "SCENARIO_RENAMED", "SCENARIO", id);
        return new ScenarioApi.Renamed(id, next);
    }
    @Transactional public ScenarioApi.Version save(UUID id, ScenarioApi.Input input, String actor) {
        if (input.source().indexOf('\0') >= 0 || !StandardCharsets.UTF_8.newEncoder().canEncode(input.source()))
            throw new Problem(400, "Script source must be valid UTF-8 text without null characters.");
        byte[] bytes = input.source().getBytes(StandardCharsets.UTF_8);
        if (bytes.length > 65536) throw new Problem(400, "Script source exceeds the 64 KiB UTF-8 limit.");
        String hash = Sha256.hex(bytes);
        int version = 1;
        if (id == null) {
            if (input.expectedVersion() != null) throw new Problem(400, "New scenarios must not specify an expected version.");
            id = UUID.randomUUID();
            db.update("INSERT INTO scenario(id,name) VALUES (?,?)", id, input.name().trim());
        } else {
            var current = db.query("SELECT latest_version,name FROM scenario WHERE id=? FOR UPDATE", (row, index) -> new Object[]{row.getInt(1), row.getString(2)}, id);
            if (current.isEmpty()) throw new Problem(404, "Scenario not found.");
            int previous = (Integer) current.getFirst()[0];
            if (input.expectedVersion() == null || input.expectedVersion() != previous) throw new Problem(409, "A newer version exists. Reopen the scenario before saving your edits.");
            if (!input.name().trim().equals(current.getFirst()[1])) throw new Problem(400, "The saved script has a different name. If it was renamed in another tab, copy your edits and reload.");
            version = Math.addExact(previous, 1);
            db.update("UPDATE scenario SET latest_version=? WHERE id=?", version, id);
        }
        db.update("INSERT INTO scenario_version(scenario_id,version,source,sha256,created_by) VALUES (?,?,?,?,?)", id, version, input.source(), hash, actor);
        AuditLog.record(db, actor, "SCENARIO_VERSION_SAVED", "SCENARIO", id);
        return version(id, version);
    }
}
