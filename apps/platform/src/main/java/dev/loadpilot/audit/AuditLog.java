package dev.loadpilot.audit;

import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;

/** The one place that writes access_audit. Each insert joins the caller's transaction. */
public final class AuditLog {
    private AuditLog() {}

    public static void record(JdbcTemplate db, String actor, String action, String objectType, UUID objectId) {
        record(db, actor, action, objectType, objectId, "SUCCESS");
    }

    public static void record(JdbcTemplate db, String actor, String action, String objectType, UUID objectId, String outcome) {
        db.update("INSERT INTO access_audit(actor, action, object_type, object_id, outcome) VALUES (?, ?, ?, ?, ?)",
                actor, action, objectType, objectId, outcome);
    }
}
