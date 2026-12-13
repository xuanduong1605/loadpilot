-- Stage 10: Bounded adaptive load testing sessions, trial observations, and replayable decisions.
CREATE TABLE adaptive_load_session (
    id                      UUID PRIMARY KEY,
    snapshot_id             UUID NOT NULL REFERENCES experiment_input_snapshot(id),
    target_id               UUID NOT NULL REFERENCES registered_target(id),
    status                  TEXT NOT NULL CHECK (status IN ('ACTIVE', 'COMPLETED', 'CANCELLED', 'FAILED')),
    algorithm_version       TEXT NOT NULL,
    config_json             TEXT NOT NULL,
    conclusion              TEXT NOT NULL,
    highest_valid_pass_rate INTEGER,
    lowest_valid_fail_rate  INTEGER,
    next_proposed_rate      INTEGER,
    stop_reason             TEXT,
    used_trials             INTEGER NOT NULL DEFAULT 0,
    elapsed_seconds         BIGINT NOT NULL DEFAULT 0,
    created_by              TEXT NOT NULL,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE adaptive_load_trial (
    id                  UUID PRIMARY KEY,
    session_id          UUID NOT NULL REFERENCES adaptive_load_session(id) ON DELETE CASCADE,
    trial_index         INTEGER NOT NULL CHECK (trial_index >= 1),
    run_id              UUID REFERENCES experiment_run(id),
    requested_rate      INTEGER NOT NULL CHECK (requested_rate >= 1),
    achieved_rate       DOUBLE PRECISION,
    outcome             TEXT NOT NULL CHECK (outcome IN ('PASS', 'FAIL', 'INSUFFICIENT_DATA')),
    evidence_id         UUID,
    elapsed_seconds     BIGINT NOT NULL DEFAULT 0 CHECK (elapsed_seconds >= 0),
    generator_saturated BOOLEAN NOT NULL DEFAULT FALSE,
    note                TEXT,
    recorded_at         TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (session_id, trial_index)
);

CREATE TABLE adaptive_load_decision (
    id                      UUID PRIMARY KEY,
    session_id              UUID NOT NULL REFERENCES adaptive_load_session(id) ON DELETE CASCADE,
    decision_index          INTEGER NOT NULL CHECK (decision_index >= 0),
    algorithm_version       TEXT NOT NULL,
    supporting_evidence_ids TEXT NOT NULL,
    action                  TEXT NOT NULL CHECK (action IN ('PROPOSE_LOAD', 'STOP')),
    proposed_rate           INTEGER,
    conclusion              TEXT NOT NULL,
    reason                  TEXT NOT NULL,
    decided_at              TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (session_id, decision_index)
);

CREATE INDEX idx_adaptive_session_target ON adaptive_load_session(target_id, created_at DESC);
CREATE INDEX idx_adaptive_trial_session ON adaptive_load_trial(session_id, trial_index);
