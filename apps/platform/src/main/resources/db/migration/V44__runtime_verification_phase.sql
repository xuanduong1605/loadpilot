-- Bounded phase metadata for automatic signed runtime verification failures.
ALTER TABLE runtime_verification_request
    ADD COLUMN IF NOT EXISTS result_phase VARCHAR(64);
