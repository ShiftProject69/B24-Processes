-- Run with psql -X -v ON_ERROR_STOP=1 as administrator on an empty AS:DFC schema.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
SET LOCAL ROLE as_dfc_app;
DO $test$
DECLARE
    batch uuid;
    remaining integer;
BEGIN
    IF EXISTS (SELECT FROM as_dfc.jobs) THEN
        RAISE EXCEPTION 'This smoke test requires an empty schema';
    END IF;
    IF has_schema_privilege('as_dfc', 'CREATE') OR
       has_table_privilege('as_dfc.jobs', 'TRUNCATE') OR
       has_table_privilege('as_dfc.documents', 'INSERT WITH GRANT OPTION') THEN
        RAISE EXCEPTION 'Unexpected service privileges';
    END IF;

    INSERT INTO as_dfc.jobs (card_id) VALUES (101) RETURNING id INTO batch;
    INSERT INTO as_dfc.jobs (card_id) VALUES (101) ON CONFLICT DO NOTHING;
    IF FOUND THEN RAISE EXCEPTION 'Duplicate pending job'; END IF;
    UPDATE as_dfc.jobs SET status='active', submission_id='test', submission_version='1',
        source_hash=repeat('a',64), step='classifying' WHERE id=batch;
    INSERT INTO as_dfc.jobs (card_id) VALUES (101) ON CONFLICT DO NOTHING;
    IF FOUND THEN RAISE EXCEPTION 'Duplicate active job'; END IF;

    INSERT INTO as_dfc.documents (job_id, position, source_file_id, sha256, file_type, size_bytes, original_pages)
    SELECT batch, n, 201, CASE WHEN n=2 THEN sha256('1'::bytea) ELSE sha256(n::text::bytea) END,
           'pdf', 1000, 1 FROM generate_series(1,500) n;
    INSERT INTO as_dfc.classifications
        (document_id, page_from, page_to, document_no, page_no, kind, currency, language, model, prompt_version, tariff_version)
    SELECT id, 1, 1, 1, 1, 'invoice', 'EUR', 'pl', 'synthetic', '1', '1'
    FROM as_dfc.documents WHERE job_id=batch AND position<=350;
    IF (SELECT count(*) FROM as_dfc.documents WHERE job_id=batch) <> 500 OR
       (SELECT count(*) FROM as_dfc.classifications) <> 350 OR
       (SELECT count(*) FROM as_dfc.documents WHERE job_id=batch AND sha256=sha256('1'::bytea)) <> 2 THEN
        RAISE EXCEPTION 'Unexpected inventory or classification count';
    END IF;
    INSERT INTO as_dfc.classifications SELECT * FROM as_dfc.classifications ON CONFLICT DO NOTHING;
    IF FOUND THEN RAISE EXCEPTION 'Duplicate classification'; END IF;
    SELECT count(*) INTO remaining FROM as_dfc.documents d WHERE job_id=batch AND NOT EXISTS
        (SELECT FROM as_dfc.classifications c WHERE c.document_id=d.id AND c.model='synthetic'
         AND c.prompt_version='1' AND c.tariff_version='1' AND c.page_from=1 AND c.page_to=1);
    IF remaining <> 150 THEN RAISE EXCEPTION 'Unexpected pending count %', remaining; END IF;
    RAISE NOTICE '500 positions, two identical copies, 350 results, 150 pending';

    UPDATE as_dfc.jobs SET status='interrupted', last_progress_at=now()-interval '72 hours' WHERE id=batch;
    INSERT INTO as_dfc.jobs (card_id, status, last_progress_at, completed_at) VALUES
        (102,'waiting',now()-interval '73 hours',NULL),
        (103,'active',now()-interval '73 hours',NULL),
        (104,'completed',now(),now()-interval '72 hours'),
        (105,'completed',now()-interval '73 hours',now()-interval '71 hours'),
        (106,'interrupted',now()-interval '71 hours',NULL);
    DELETE FROM as_dfc.jobs WHERE
        (status='interrupted' AND last_progress_at<=now()-interval '72 hours') OR
        (status='completed' AND completed_at<=now()-interval '72 hours');
    IF (SELECT array_agg(card_id ORDER BY card_id) FROM as_dfc.jobs)
        IS DISTINCT FROM ARRAY[102,103,105,106]::bigint[] OR
        EXISTS (SELECT FROM as_dfc.documents) OR EXISTS (SELECT FROM as_dfc.classifications) THEN
        RAISE EXCEPTION 'Retention or cascading delete failed';
    END IF;
    RAISE NOTICE 'Expiry at 72h, cascade, retention at 71h and waiting/active at 73h OK';
END
$test$;
ROLLBACK;
