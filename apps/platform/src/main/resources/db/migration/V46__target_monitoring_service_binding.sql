ALTER TABLE registered_target
    ADD COLUMN IF NOT EXISTS monitoring_service_name VARCHAR(63),
    ADD COLUMN IF NOT EXISTS monitoring_service_uid VARCHAR(128);

ALTER TABLE registered_target
    DROP CONSTRAINT IF EXISTS chk_registered_target_monitoring_service_name;

ALTER TABLE registered_target
    ADD CONSTRAINT chk_registered_target_monitoring_service_name
        CHECK (monitoring_service_name IS NULL
            OR monitoring_service_name ~ '^[a-z0-9]([-a-z0-9]*[a-z0-9])?$');
