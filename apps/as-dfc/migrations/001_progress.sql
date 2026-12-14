-- Apply once as the schema owner using psql -X -v ON_ERROR_STOP=1.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE as_dfc.jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    card_id bigint NOT NULL CHECK (card_id > 0),
    submission_id varchar(128),
    submission_version varchar(128),
    source_hash text CHECK (source_hash ~ '^[0-9a-f]{64}$'),
    status text NOT NULL DEFAULT 'waiting'
        CHECK (status IN ('waiting','active','interrupted','completed')),
    step text CHECK (step IN ('preparing','uploading_archives','uploading_documents',
                               'classifying','calculating','generating_reports','publishing')),
    error_code varchar(64) CHECK (error_code ~ '^[A-Z0-9_]+$'),
    total_units bigint CHECK (total_units >= 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    last_progress_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz,
    CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
    UNIQUE (card_id, source_hash)
);

-- A webhook can precede the submission ID and the final file list.
CREATE UNIQUE INDEX jobs_one_pending_per_card ON as_dfc.jobs (card_id)
    WHERE status <> 'completed';
CREATE INDEX jobs_interrupted ON as_dfc.jobs (last_progress_at) WHERE status = 'interrupted';
CREATE INDEX jobs_completed ON as_dfc.jobs (completed_at) WHERE status = 'completed';

CREATE TABLE as_dfc.documents (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id uuid NOT NULL REFERENCES as_dfc.jobs ON DELETE CASCADE,
    position integer NOT NULL CHECK (position > 0),
    source_file_id bigint NOT NULL CHECK (source_file_id > 0),
    sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
    file_type varchar(32) NOT NULL CHECK (file_type ~ '^[a-z0-9_]+$'),
    size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
    zip_part integer CHECK (zip_part > 0),
    archive_file_id bigint CHECK (archive_file_id > 0),
    bitrix_file_id bigint CHECK (bitrix_file_id > 0),
    original_pages integer CHECK (original_pages > 0),
    characters bigint CHECK (characters >= 0),
    calculated_pages integer CHECK (calculated_pages >= 0),
    UNIQUE (job_id, position)
);

-- Persist every validated range in one transaction. Page numbers are absolute.
-- Separate logical documents may share a calculated page. Merge overlapping
-- PDF ranges before assigning units. A NULL unit count means not yet priced.
CREATE TABLE as_dfc.classifications (
    document_id uuid NOT NULL REFERENCES as_dfc.documents ON DELETE CASCADE,
    page_from integer NOT NULL CHECK (page_from > 0),
    page_to integer NOT NULL CHECK (page_to >= page_from),
    document_no integer NOT NULL CHECK (document_no > 0),
    page_no integer NOT NULL CHECK (page_no BETWEEN page_from AND page_to),
    kind text NOT NULL CHECK (kind IN ('invoice','bill','pro_forma','contract','statement','other')),
    currency text CHECK (currency ~ '^[A-Z]{3}$'),
    language text NOT NULL CHECK (language IN ('pl','other','unknown')),
    model varchar(128) NOT NULL CHECK (model <> ''),
    prompt_version varchar(128) NOT NULL CHECK (prompt_version <> ''),
    tariff_version varchar(128) NOT NULL CHECK (tariff_version <> ''),
    tariff_units integer CHECK (tariff_units >= 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((kind IN ('invoice','bill','pro_forma')) = (currency IS NOT NULL)),
    CHECK (currency IS NOT NULL OR language <> 'unknown'),
    PRIMARY KEY (document_id, page_from, page_to, document_no, page_no, model, prompt_version, tariff_version)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON as_dfc.jobs, as_dfc.documents, as_dfc.classifications TO as_dfc_app;
COMMIT;
