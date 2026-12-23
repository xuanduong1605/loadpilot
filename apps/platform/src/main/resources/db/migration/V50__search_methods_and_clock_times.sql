-- Sweeps run through the same sessions as adaptive search so their results can be compared.
ALTER TABLE adaptive_load_session
    ADD COLUMN method TEXT NOT NULL DEFAULT 'ADAPTIVE' CHECK (method IN ('ADAPTIVE', 'FULL_SWEEP', 'STOPPING_SWEEP')),
    ADD COLUMN finished_at TIMESTAMPTZ;

-- Clock time of each load test, including start-up and warm-up. elapsed_seconds holds only the measurement window.
ALTER TABLE adaptive_load_trial
    ADD COLUMN started_at TIMESTAMPTZ;

UPDATE adaptive_load_session SET finished_at = updated_at WHERE status <> 'ACTIVE';
UPDATE adaptive_load_trial t SET started_at = r.created_at FROM experiment_run r WHERE r.id = t.run_id;
