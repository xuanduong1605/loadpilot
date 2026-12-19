-- LP-03: Timestamped target resource samples collected during active runs for post-warm-up window maxima.
CREATE TABLE IF NOT EXISTS experiment_resource_sample (
    id UUID PRIMARY KEY,
    run_id UUID NOT NULL REFERENCES experiment_run(id),
    attempt_id UUID NOT NULL,
    sampled_at TIMESTAMPTZ NOT NULL,
    oldest_metric_at TIMESTAMPTZ,
    deployment_uid VARCHAR(128),
    pod_count INT NOT NULL,
    pod_names_json TEXT NOT NULL,
    cpu_millicores_sum DOUBLE PRECISION,
    memory_mib_sum DOUBLE PRECISION,
    source VARCHAR(128) NOT NULL,
    state VARCHAR(32) NOT NULL,
    reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_experiment_resource_sample_run_window
    ON experiment_resource_sample (run_id, attempt_id, sampled_at);

-- LP-01: Allow immutable derived single-run trial snapshots linked to an adaptive/optimization parent snapshot
-- while preserving unique (draft_id, draft_revision) for user-finalized root snapshots.
ALTER TABLE experiment_input_snapshot
    ADD COLUMN IF NOT EXISTS derived_from_snapshot_id UUID REFERENCES experiment_input_snapshot(id);

ALTER TABLE experiment_input_snapshot
    DROP CONSTRAINT IF EXISTS experiment_input_snapshot_draft_id_draft_revision_key;

CREATE UNIQUE INDEX IF NOT EXISTS idx_snapshot_draft_rev_root
    ON experiment_input_snapshot (draft_id, draft_revision)
    WHERE derived_from_snapshot_id IS NULL;

-- LP-01: Durable adaptive trial orchestration state & waiting/blocked admission diagnostics.
ALTER TABLE adaptive_load_session
    ADD COLUMN IF NOT EXISTS active_trial_index INT,
    ADD COLUMN IF NOT EXISTS active_run_id UUID,
    ADD COLUMN IF NOT EXISTS active_trial_snapshot_id UUID,
    ADD COLUMN IF NOT EXISTS waiting_reason VARCHAR(64),
    ADD COLUMN IF NOT EXISTS waiting_detail TEXT,
    ADD COLUMN IF NOT EXISTS waiting_profile_sha256 VARCHAR(64),
    ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- LP-02: Durable optimization authorization metadata & operator ownership.
ALTER TABLE optimization_session
    ADD COLUMN IF NOT EXISTS owner_id VARCHAR(128),
    ADD COLUMN IF NOT EXISTS mutation_authorized BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS authorized_deployment_uid VARCHAR(128),
    ADD COLUMN IF NOT EXISTS authorized_container VARCHAR(64);
