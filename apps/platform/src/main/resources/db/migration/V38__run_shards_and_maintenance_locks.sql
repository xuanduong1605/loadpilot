-- Stage 15 & 16: Distributed k6 run shards and atomic maintenance/deployment lock.
CREATE TABLE experiment_run_shard (
    id                   UUID PRIMARY KEY,
    run_id               UUID NOT NULL REFERENCES experiment_run(id) ON DELETE CASCADE,
    attempt_id           UUID NOT NULL,
    shard_index          INTEGER NOT NULL CHECK (shard_index >= 0),
    shard_count          INTEGER NOT NULL CHECK (shard_count >= 1 AND shard_count <= 16),
    worker_name          TEXT NOT NULL,
    worker_uid           TEXT,
    segment_spec         TEXT NOT NULL,
    requested_rate       INTEGER NOT NULL CHECK (requested_rate >= 1),
    allocated_cpu_m      INTEGER NOT NULL CHECK (allocated_cpu_m >= 50),
    allocated_memory_mib INTEGER NOT NULL CHECK (allocated_memory_mib >= 64),
    status               TEXT NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'STOPPING', 'COMPLETED', 'FAILED', 'CANCELLED', 'MISSING')),
    window_start_at      TIMESTAMPTZ,
    window_end_at        TIMESTAMPTZ,
    achieved_rate        DOUBLE PRECISION,
    total_requests       BIGINT,
    failed_requests      BIGINT,
    dropped_iterations   BIGINT,
    histogram_json       TEXT,
    generator_saturated  BOOLEAN NOT NULL DEFAULT FALSE,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (run_id, attempt_id, shard_index)
);

CREATE INDEX idx_run_shard_run ON experiment_run_shard(run_id, shard_index);

CREATE TABLE platform_maintenance_lock (
    lock_name   TEXT PRIMARY KEY CHECK (lock_name = 'PRIMARY'),
    locked      BOOLEAN NOT NULL DEFAULT FALSE,
    owner_id    TEXT,
    reason      TEXT,
    acquired_at TIMESTAMPTZ,
    expires_at  TIMESTAMPTZ,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO platform_maintenance_lock(lock_name, locked) VALUES ('PRIMARY', FALSE)
ON CONFLICT (lock_name) DO NOTHING;
