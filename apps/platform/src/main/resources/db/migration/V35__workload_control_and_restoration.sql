-- Stage 11: Safe workload ownership/fencing, original controlled-field snapshots, and verified restoration.
CREATE TABLE workload_lease (
    target_id          UUID PRIMARY KEY REFERENCES registered_target(id),
    namespace          TEXT NOT NULL,
    deployment         TEXT NOT NULL,
    container          TEXT NOT NULL,
    workload_uid       TEXT NOT NULL,
    owner_id           TEXT NOT NULL,
    fencing_generation BIGINT NOT NULL DEFAULT 1 CHECK (fencing_generation >= 1),
    status             TEXT NOT NULL CHECK (status IN ('ACTIVE', 'RECOVERY_LOCKED', 'RELEASED')),
    heartbeat_at       TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at         TIMESTAMPTZ NOT NULL,
    acquired_at        TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    released_at        TIMESTAMPTZ
);

CREATE TABLE workload_mutation_session (
    id                        UUID PRIMARY KEY,
    target_id                 UUID NOT NULL REFERENCES registered_target(id),
    fencing_generation        BIGINT NOT NULL CHECK (fencing_generation >= 1),
    namespace                 TEXT NOT NULL,
    deployment                TEXT NOT NULL,
    container                 TEXT NOT NULL,
    workload_uid              TEXT NOT NULL,
    original_resource_version TEXT NOT NULL,
    cpu_policy                TEXT NOT NULL CHECK (cpu_policy IN ('COUPLED_REQUEST_AND_LIMIT')),
    original_replicas         INTEGER NOT NULL CHECK (original_replicas >= 1),
    original_cpu_request_m    INTEGER NOT NULL CHECK (original_cpu_request_m >= 1),
    original_cpu_limit_m      INTEGER NOT NULL CHECK (original_cpu_limit_m >= 1),
    original_memory_request   TEXT,
    original_memory_limit     TEXT,
    applied_replicas          INTEGER,
    applied_cpu_request_m     INTEGER,
    applied_cpu_limit_m       INTEGER,
    mutation_state            TEXT NOT NULL CHECK (mutation_state IN ('SNAPSHOTTED', 'APPLYING', 'APPLIED', 'ROLLOUT_FAILED', 'STOPPED', 'DRIFT_DETECTED')),
    restoration_state         TEXT NOT NULL CHECK (restoration_state IN ('NOT_REQUIRED', 'PENDING', 'RUNNING', 'RESTORED', 'FAILED', 'DRIFT_DETECTED')),
    conflict_reason           TEXT,
    created_by                TEXT NOT NULL,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    restored_at               TIMESTAMPTZ
);

CREATE TABLE workload_operation_intent (
    id                    UUID PRIMARY KEY,
    session_id            UUID NOT NULL REFERENCES workload_mutation_session(id) ON DELETE CASCADE,
    fencing_generation    BIGINT NOT NULL,
    kind                  TEXT NOT NULL CHECK (kind IN ('PATCH_CANDIDATE', 'RESTORE_ORIGINAL')),
    desired_replicas      INTEGER NOT NULL CHECK (desired_replicas >= 1),
    desired_cpu_request_m INTEGER NOT NULL CHECK (desired_cpu_request_m >= 1),
    desired_cpu_limit_m   INTEGER NOT NULL CHECK (desired_cpu_limit_m >= 1),
    status                TEXT NOT NULL CHECK (status IN ('PENDING', 'APPLIED', 'VERIFIED', 'FAILED', 'DRIFT_DETECTED')),
    detail                TEXT,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at          TIMESTAMPTZ
);

CREATE INDEX idx_workload_session_target ON workload_mutation_session(target_id, created_at DESC);
CREATE INDEX idx_workload_intent_session ON workload_operation_intent(session_id, created_at);
