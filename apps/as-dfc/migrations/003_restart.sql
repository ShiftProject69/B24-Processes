-- Apply as the schema owner before deploying the restart worker.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE as_dfc.jobs
    ADD COLUMN signal_pending boolean NOT NULL DEFAULT false,
    ADD COLUMN review_phase text CHECK (review_phase IN ('paused','clearing','running')),
    ADD COLUMN previous_archives bigint[] NOT NULL DEFAULT '{}',
    ADD COLUMN previous_documents bigint[] NOT NULL DEFAULT '{}',
    ADD COLUMN report_ids bigint[] NOT NULL DEFAULT '{}';
COMMIT;
