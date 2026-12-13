-- Stage 14: Immutable report snapshots and evidence-safe retention tracking.
CREATE TABLE report_snapshot (
    id                  UUID PRIMARY KEY,
    run_id              UUID NOT NULL REFERENCES experiment_run(id),
    snapshot_id         UUID NOT NULL REFERENCES experiment_input_snapshot(id),
    verdict_id          UUID REFERENCES experiment_measurement_verdict(id),
    workload_session_id UUID REFERENCES workload_mutation_session(id),
    schema_version      TEXT NOT NULL,
    report_json         TEXT NOT NULL,
    sha256              TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    created_by          TEXT NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    retained_until      TIMESTAMPTZ
);

CREATE INDEX idx_report_snapshot_run ON report_snapshot(run_id, created_at DESC);
CREATE INDEX idx_report_snapshot_input ON report_snapshot(snapshot_id, created_at DESC);
