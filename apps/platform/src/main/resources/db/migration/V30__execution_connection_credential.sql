CREATE TABLE worker_connection (
    target_id UUID PRIMARY KEY REFERENCES registered_target(id),
    revision BIGINT NOT NULL CHECK (revision > 0),
    version BIGINT NOT NULL CHECK (version > 0),
    kubernetes_url VARCHAR(2048) NOT NULL,
    kubernetes_ca TEXT NOT NULL,
    kubernetes_token TEXT NOT NULL,
    account_name VARCHAR(253),
    account_uid VARCHAR(128),
    runner_namespace VARCHAR(63),
    legacy BOOLEAN NOT NULL,
    CHECK (legacy OR (account_name IS NOT NULL AND account_uid IS NOT NULL AND runner_namespace IS NOT NULL))
);

-- Existing execution grants keep their reviewed endpoint and revision, even after inspection settings are edited.
INSERT INTO worker_connection (target_id, revision, version, kubernetes_url, kubernetes_ca, kubernetes_token, legacy)
SELECT target_id, revision, 1, kubernetes_url, kubernetes_ca, kubernetes_token, TRUE FROM system_connection;
