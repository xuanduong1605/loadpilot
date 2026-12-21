-- V45: Automatic inspection ServiceAccount token self-renewal, independent credential versions,
-- and explicit Prometheus authentication mode (INDEPENDENT vs SHARED_KUBERNETES).
-- Existing rows default to auto_renewable = FALSE and renewal_status = 'NOT_ENROLLED' so
-- legacy credentials stay functional and surface a clear one-time enrollment action.

ALTER TABLE project_connection
    ADD COLUMN version BIGINT NOT NULL DEFAULT 1 CHECK (version > 0),
    ADD COLUMN prometheus_version BIGINT NOT NULL DEFAULT 1 CHECK (prometheus_version > 0),
    ADD COLUMN prometheus_auth_mode VARCHAR(32) NOT NULL DEFAULT 'INDEPENDENT'
        CHECK (prometheus_auth_mode IN ('INDEPENDENT', 'SHARED_KUBERNETES')),
    ADD COLUMN account_name VARCHAR(253),
    ADD COLUMN account_uid VARCHAR(128),
    ADD COLUMN account_namespace VARCHAR(63),
    ADD COLUMN auto_renewable BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN token_expires_at TIMESTAMPTZ,
    ADD COLUMN renewal_status VARCHAR(32) NOT NULL DEFAULT 'NOT_ENROLLED'
        CHECK (renewal_status IN ('NOT_ENROLLED', 'READY', 'RENEWING', 'RECONNECTING', 'PERMISSION_DENIED', 'ACTION_REQUIRED')),
    ADD COLUMN renewal_message VARCHAR(500),
    ADD COLUMN last_renewed_at TIMESTAMPTZ,
    ADD COLUMN last_renewal_attempt_at TIMESTAMPTZ,
    ADD COLUMN next_retry_at TIMESTAMPTZ,
    ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0);

ALTER TABLE system_connection
    ADD COLUMN version BIGINT NOT NULL DEFAULT 1 CHECK (version > 0),
    ADD COLUMN prometheus_version BIGINT NOT NULL DEFAULT 1 CHECK (prometheus_version > 0),
    ADD COLUMN prometheus_auth_mode VARCHAR(32) NOT NULL DEFAULT 'INDEPENDENT'
        CHECK (prometheus_auth_mode IN ('INDEPENDENT', 'SHARED_KUBERNETES')),
    ADD COLUMN account_name VARCHAR(253),
    ADD COLUMN account_uid VARCHAR(128),
    ADD COLUMN account_namespace VARCHAR(63),
    ADD COLUMN auto_renewable BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN token_expires_at TIMESTAMPTZ,
    ADD COLUMN renewal_status VARCHAR(32) NOT NULL DEFAULT 'NOT_ENROLLED'
        CHECK (renewal_status IN ('NOT_ENROLLED', 'READY', 'RENEWING', 'RECONNECTING', 'PERMISSION_DENIED', 'ACTION_REQUIRED')),
    ADD COLUMN renewal_message VARCHAR(500),
    ADD COLUMN last_renewed_at TIMESTAMPTZ,
    ADD COLUMN last_renewal_attempt_at TIMESTAMPTZ,
    ADD COLUMN next_retry_at TIMESTAMPTZ,
    ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0);

CREATE INDEX idx_project_connection_auto_renew
    ON project_connection (auto_renewable, next_retry_at)
    WHERE auto_renewable = TRUE;

CREATE INDEX idx_system_connection_auto_renew
    ON system_connection (auto_renewable, next_retry_at)
    WHERE auto_renewable = TRUE;
