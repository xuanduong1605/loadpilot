-- Stage 9: Deterministic measurement evidence and immutable SLO verdicts.
CREATE TABLE experiment_measurement_verdict (
    id                UUID PRIMARY KEY,
    run_id            UUID NOT NULL UNIQUE REFERENCES experiment_run(id),
    attempt_id        UUID NOT NULL,
    snapshot_id       UUID NOT NULL REFERENCES experiment_input_snapshot(id),
    algorithm_version TEXT NOT NULL,
    outcome           TEXT NOT NULL CHECK (outcome IN ('PASS', 'FAIL', 'INSUFFICIENT_DATA')),
    evidence_json     TEXT NOT NULL,
    verdict_json      TEXT NOT NULL,
    sha256            TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    evaluated_at      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_measurement_verdict_snapshot ON experiment_measurement_verdict(snapshot_id, evaluated_at DESC);
