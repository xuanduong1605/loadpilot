-- A separate credential that may change one registered Deployment. Never shared with inspection or load workers.
-- It keeps its own endpoint so a restoration still works after the read-only connection is edited.
CREATE TABLE workload_change_access (
    target_id        UUID PRIMARY KEY REFERENCES registered_target(id),
    version          BIGINT NOT NULL CHECK (version > 0),
    namespace        TEXT NOT NULL,
    deployment       TEXT NOT NULL,
    container        TEXT NOT NULL,
    kubernetes_url   VARCHAR(2048) NOT NULL,
    kubernetes_ca    TEXT NOT NULL,
    kubernetes_token TEXT NOT NULL,
    account_name     VARCHAR(253) NOT NULL,
    account_uid      VARCHAR(128) NOT NULL,
    token_expires_at TIMESTAMPTZ,
    updated_by       TEXT NOT NULL,
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
