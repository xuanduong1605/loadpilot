-- The optimizer runs in saved steps, so progress, stop and restart recovery never depend on one request.
ALTER TABLE optimization_session
    ADD COLUMN phase TEXT NOT NULL DEFAULT 'FINISHED'
        CHECK (phase IN ('PREPARING', 'CHANGING', 'MEASURING', 'RESTORING', 'FINISHED')),
    ADD COLUMN matching_results INTEGER NOT NULL DEFAULT 1 CHECK (matching_results BETWEEN 1 AND 5),
    ADD COLUMN time_budget_seconds INTEGER CHECK (time_budget_seconds > 0),
    ADD COLUMN trial_seconds INTEGER CHECK (trial_seconds > 0),
    ADD COLUMN trial_snapshot_id UUID REFERENCES experiment_input_snapshot(id),
    ADD COLUMN active_replicas INTEGER,
    ADD COLUMN active_cpu_m INTEGER,
    ADD COLUMN active_reason TEXT,
    ADD COLUMN waiting_reason TEXT,
    ADD COLUMN waiting_since TIMESTAMPTZ,
    ADD COLUMN finished_at TIMESTAMPTZ;

ALTER TABLE optimization_session ALTER COLUMN phase DROP DEFAULT;
ALTER TABLE optimization_session ALTER COLUMN matching_results DROP DEFAULT;

CREATE UNIQUE INDEX optimization_session_one_per_target ON optimization_session(target_id) WHERE phase <> 'FINISHED';

-- One row per load test of a setup. The key is saved before the run is requested, so a repeat finds the same run.
CREATE TABLE optimization_trial (
    id              UUID PRIMARY KEY,
    session_id      UUID NOT NULL REFERENCES optimization_session(id) ON DELETE CASCADE,
    candidate_index INTEGER NOT NULL CHECK (candidate_index >= 1),
    trial_index     INTEGER NOT NULL CHECK (trial_index >= 1),
    request_key     UUID NOT NULL UNIQUE,
    run_id          UUID REFERENCES experiment_run(id),
    outcome         TEXT CHECK (outcome IN ('PASS', 'FAIL', 'INSUFFICIENT_DATA')),
    latency_ms      DOUBLE PRECISION,
    error_ratio     DOUBLE PRECISION,
    achieved_rate   DOUBLE PRECISION,
    note            TEXT,
    started_at      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    recorded_at     TIMESTAMPTZ,
    UNIQUE (session_id, candidate_index, trial_index)
);
