-- Indexes for hot project/target lookups, active-run guards, recovery reconciliation, and running HTTP capture.
CREATE INDEX IF NOT EXISTS registered_target_namespace
    ON registered_target(namespace);

CREATE INDEX IF NOT EXISTS experiment_resource_recovery_run
    ON experiment_resource_recovery(run_id);

CREATE INDEX IF NOT EXISTS experiment_worker_activation_run
    ON experiment_worker_activation(run_id);

CREATE INDEX IF NOT EXISTS experiment_run_target
    ON experiment_run(target_id);

CREATE INDEX IF NOT EXISTS experiment_attempt_running_capture
    ON experiment_attempt(next_http_capture_at)
    WHERE worker_state = 'RUNNING';

-- Superseded by experiment_draft_library (created_by, updated_at DESC, id DESC) from V28.
DROP INDEX IF EXISTS experiment_draft_updated;
