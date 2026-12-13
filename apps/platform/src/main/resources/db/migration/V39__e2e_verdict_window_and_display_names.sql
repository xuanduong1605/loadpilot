-- E2E fixes: server-side experiment display names, repeat runs from immutable snapshots,
-- and actionable transient recovery metadata.
ALTER TABLE experiment_draft ADD COLUMN display_name VARCHAR(120);
ALTER TABLE experiment_input_snapshot ADD COLUMN display_name VARCHAR(120);
ALTER TABLE experiment_run ADD COLUMN display_name VARCHAR(120);
ALTER TABLE experiment_run ADD COLUMN repeat_of_run_id UUID REFERENCES experiment_run(id);
ALTER TABLE experiment_run ADD COLUMN last_observation_reason TEXT;
ALTER TABLE experiment_run ADD COLUMN last_observed_at TIMESTAMPTZ;

ALTER TABLE experiment_run DROP CONSTRAINT IF EXISTS experiment_run_snapshot_id_key;
CREATE INDEX IF NOT EXISTS idx_experiment_run_snapshot ON experiment_run(snapshot_id, created_at DESC);
