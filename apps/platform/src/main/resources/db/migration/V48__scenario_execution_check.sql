-- Execution rules result against one service, as it was at check time. NULL means the check named no service.
ALTER TABLE scenario_validation ADD COLUMN execution_target_id UUID;
ALTER TABLE scenario_validation ADD COLUMN execution_target_name TEXT;
ALTER TABLE scenario_validation ADD COLUMN execution_accepted BOOLEAN;
ALTER TABLE scenario_validation ADD COLUMN execution_findings JSONB;
ALTER TABLE scenario_validation ADD CONSTRAINT scenario_validation_execution_complete
    CHECK (num_nonnulls(execution_target_id, execution_target_name, execution_accepted, execution_findings) IN (0, 4));
