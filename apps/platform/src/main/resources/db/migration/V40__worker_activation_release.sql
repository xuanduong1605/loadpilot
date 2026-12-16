-- This is the release which claimed activation, independent of draft and repeat names.
ALTER TABLE experiment_attempt ADD COLUMN activation_release VARCHAR(40)
    CHECK (activation_release IS NULL OR activation_release ~ '^[0-9a-f]{40}$');

-- Allowlisted non-secret diagnostic code explaining why pre-worker start admission was rejected.
ALTER TABLE experiment_start_workflow ADD COLUMN admission_detail VARCHAR(64)
    CHECK (admission_detail IS NULL OR admission_detail IN (
        'ACTIVE_EGRESS_POLICY', 'RUNTIME_STATE_CHANGED', 'RUNTIME_UNAVAILABLE',
        'RECEIPT_EXPIRED', 'VALIDITY_TOO_SHORT', 'SIGNATURE_INVALID',
        'POLICY_MISMATCH', 'MISSING', 'RUNTIME_ADMISSION_DENIED'));
