-- Stage 12: Bounded CPU/replica optimization sessions and candidate comparison evidence.
CREATE TABLE optimization_session (
    id                      UUID PRIMARY KEY,
    snapshot_id             UUID NOT NULL REFERENCES experiment_input_snapshot(id),
    target_id               UUID NOT NULL REFERENCES registered_target(id),
    workload_session_id     UUID REFERENCES workload_mutation_session(id),
    status                  TEXT NOT NULL CHECK (status IN ('ACTIVE', 'COMPLETED', 'CANCELLED', 'FAILED')),
    algorithm_version       TEXT NOT NULL,
    policy_json             TEXT NOT NULL,
    conclusion              TEXT NOT NULL,
    best_candidate_index    INTEGER,
    best_allocated_cpu_m    INTEGER,
    recommended_replicas    INTEGER,
    recommended_cpu_m       INTEGER,
    stop_reason             TEXT,
    restoration_state       TEXT NOT NULL DEFAULT 'NOT_REQUIRED',
    created_by              TEXT NOT NULL,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE optimization_candidate (
    id                    UUID PRIMARY KEY,
    session_id            UUID NOT NULL REFERENCES optimization_session(id) ON DELETE CASCADE,
    candidate_index       INTEGER NOT NULL CHECK (candidate_index >= 1),
    replicas              INTEGER NOT NULL CHECK (replicas >= 1),
    cpu_millicores        INTEGER NOT NULL CHECK (cpu_millicores >= 50),
    total_allocated_cpu_m INTEGER NOT NULL CHECK (total_allocated_cpu_m >= 50),
    tested_load_rate      INTEGER NOT NULL CHECK (tested_load_rate >= 1),
    rollout_succeeded     BOOLEAN NOT NULL,
    verdict               TEXT NOT NULL CHECK (verdict IN ('PASS', 'FAIL', 'INSUFFICIENT_DATA', 'ROLLOUT_FAILED')),
    feasible              BOOLEAN NOT NULL,
    measured_p95_ms       DOUBLE PRECISION,
    measured_error_ratio  DOUBLE PRECISION,
    evidence_id           UUID,
    selection_reason      TEXT NOT NULL,
    note                  TEXT,
    evaluated_at          TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (session_id, candidate_index),
    UNIQUE (session_id, replicas, cpu_millicores)
);

CREATE INDEX idx_optimization_session_target ON optimization_session(target_id, created_at DESC);
CREATE INDEX idx_optimization_candidate_session ON optimization_candidate(session_id, candidate_index);
