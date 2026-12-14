-- Apply as the schema owner before deploying the diagnostics worker.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE as_dfc.jobs
    ADD COLUMN attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    ADD COLUMN failed_at timestamptz,
    ADD COLUMN error_stage varchar(32) CHECK (error_stage ~ '^[A-Z_]+$'),
    ADD COLUMN error_scope varchar(16) CHECK (error_scope IN ('source','archive','document')),
    ADD COLUMN error_position integer CHECK (error_position > 0),
    ADD COLUMN requires_review boolean NOT NULL DEFAULT false,
    ADD COLUMN next_retry_at timestamptz,
    ADD CHECK ((error_position IS NULL) = (error_scope IS NULL)),
    ADD CHECK (NOT requires_review OR (status = 'interrupted' AND next_retry_at IS NULL));
COMMIT;
