-- A full grid runs through the same sessions as the search, so their results can be compared.
ALTER TABLE optimization_session
    ADD COLUMN method TEXT NOT NULL DEFAULT 'SEARCH' CHECK (method IN ('SEARCH', 'FULL_GRID'));
