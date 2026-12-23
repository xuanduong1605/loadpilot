-- Timestamped CPU and memory readings of the k6 worker Pod during a run. They become generator health in the verdict evidence.
CREATE TABLE experiment_generator_sample (
    id UUID PRIMARY KEY,
    run_id UUID NOT NULL REFERENCES experiment_run(id) ON DELETE CASCADE,
    attempt_id UUID NOT NULL,
    sampled_at TIMESTAMPTZ NOT NULL,
    metric_at TIMESTAMPTZ,
    pod_uid VARCHAR(128),
    cpu_millicores DOUBLE PRECISION CHECK (cpu_millicores >= 0),
    memory_mib DOUBLE PRECISION CHECK (memory_mib >= 0),
    state VARCHAR(16) NOT NULL CHECK (state IN ('READY','MISSING','STALE','INVALID','FORBIDDEN','UNAVAILABLE')),
    CHECK (state <> 'READY' OR (metric_at IS NOT NULL AND pod_uid IS NOT NULL AND cpu_millicores IS NOT NULL AND memory_mib IS NOT NULL))
);

CREATE INDEX idx_experiment_generator_sample_window
    ON experiment_generator_sample (run_id, attempt_id, sampled_at);
