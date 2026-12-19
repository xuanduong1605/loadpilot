-- Automatic signed runtime verification: enrolled verifier workers and durable verification leases (API v1).

CREATE TABLE runtime_verifier_worker (
    worker_id VARCHAR(64) PRIMARY KEY,
    display_name VARCHAR(120) NOT NULL,
    runner_namespace VARCHAR(63) NOT NULL,
    project_namespace VARCHAR(63),
    target_ids_json TEXT NOT NULL DEFAULT '[]',
    issuer_key_id VARCHAR(64) NOT NULL UNIQUE,
    public_key_spki_b64 TEXT NOT NULL,
    verifier_sha256 CHAR(64) NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    version BIGINT NOT NULL DEFAULT 1,
    last_seen_at TIMESTAMPTZ,
    created_by VARCHAR(100) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_runtime_verifier_namespace
    ON runtime_verifier_worker (runner_namespace)
    WHERE enabled = TRUE;

CREATE TABLE runtime_verification_request (
    id UUID PRIMARY KEY,
    worker_id VARCHAR(64) NOT NULL REFERENCES runtime_verifier_worker (worker_id) ON DELETE CASCADE,
    runner_namespace VARCHAR(63) NOT NULL,
    snapshot_id UUID NOT NULL REFERENCES experiment_input_snapshot (id),
    target_id UUID NOT NULL REFERENCES registered_target (id),
    profile_sha256 CHAR(64) NOT NULL,
    status VARCHAR(24) NOT NULL,
    attempt_number INTEGER NOT NULL DEFAULT 1,
    trigger_source VARCHAR(32) NOT NULL DEFAULT 'OPERATOR',
    requested_by VARCHAR(100) NOT NULL,
    lease_expires_at TIMESTAMPTZ,
    review_json TEXT,
    result_code VARCHAR(64),
    result_detail TEXT,
    receipt_sha256 CHAR(64),
    receipt_verification_id UUID,
    receipt_issuer_key_id VARCHAR(64),
    receipt_valid_until TIMESTAMPTZ,
    receipt_verified_nodes INTEGER,
    receipt_envelope_json TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    claimed_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_runtime_verif_status CHECK (status IN ('QUEUED', 'VERIFYING', 'SUCCEEDED', 'FAILED', 'INTERRUPTED', 'EXPIRED'))
);

-- Coalesce active/pending verification requests per worker and canonical runtime profile.
CREATE UNIQUE INDEX idx_runtime_verif_active_profile
    ON runtime_verification_request (worker_id, profile_sha256)
    WHERE status IN ('QUEUED', 'VERIFYING');

-- Enforce at most one active verifying lease per worker namespace at any time.
CREATE UNIQUE INDEX idx_runtime_verif_active_namespace
    ON runtime_verification_request (runner_namespace)
    WHERE status = 'VERIFYING';

CREATE INDEX idx_runtime_verif_snapshot
    ON runtime_verification_request (snapshot_id, created_at DESC);

CREATE INDEX idx_runtime_verif_profile
    ON runtime_verification_request (profile_sha256, created_at DESC);

CREATE INDEX idx_runtime_verif_worker_queue
    ON runtime_verification_request (worker_id, status, created_at ASC);
