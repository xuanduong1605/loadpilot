-- Widen access_audit.action so descriptive action names such as EXECUTION_CREDENTIAL_AUTO_RENEWED (33 chars)
-- commit cleanly without rolling back worker token renewal transactions.
ALTER TABLE access_audit ALTER COLUMN action TYPE VARCHAR(64);
