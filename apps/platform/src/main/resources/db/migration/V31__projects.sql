CREATE TABLE project (
    namespace VARCHAR(63) PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    default_base_url VARCHAR(2048) NOT NULL DEFAULT '',
    production_locked BOOLEAN NOT NULL DEFAULT FALSE,
    revision BIGINT NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE project_connection (
    namespace VARCHAR(63) PRIMARY KEY REFERENCES project(namespace) ON DELETE CASCADE,
    revision BIGINT NOT NULL DEFAULT 1 CHECK (revision > 0),
    kubernetes_url VARCHAR(2048) NOT NULL,
    kubernetes_ca TEXT NOT NULL,
    kubernetes_token TEXT NOT NULL,
    prometheus_url VARCHAR(2048) NOT NULL DEFAULT '',
    prometheus_ca TEXT NOT NULL DEFAULT '',
    prometheus_token TEXT NOT NULL DEFAULT '',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE project_worker_connection (
    namespace VARCHAR(63) PRIMARY KEY REFERENCES project(namespace) ON DELETE CASCADE,
    revision BIGINT NOT NULL DEFAULT 1 CHECK (revision > 0),
    version BIGINT NOT NULL DEFAULT 1 CHECK (version > 0),
    kubernetes_url VARCHAR(2048) NOT NULL,
    kubernetes_ca TEXT NOT NULL,
    kubernetes_token TEXT NOT NULL,
    account_name VARCHAR(253) NOT NULL,
    account_uid VARCHAR(128) NOT NULL,
    runner_namespace VARCHAR(63) NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Seed a project row for every namespace already referenced by registered targets.
INSERT INTO project (namespace, name, production_locked)
SELECT
    namespace,
    namespace,
    BOOL_OR(environment = 'PRODUCTION')
FROM registered_target
GROUP BY namespace
ON CONFLICT (namespace) DO NOTHING;
