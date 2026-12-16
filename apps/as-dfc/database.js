import { Client, Pool } from 'pg';

const columns = {
	jobs: {
		signal_pending: 'bool', review_phase: 'text', previous_archives: '_int8', previous_documents: '_int8', report_ids: '_int8',
		id: 'uuid', card_id: 'int8', submission_id: 'varchar', submission_version: 'varchar',
		source_hash: 'text', status: 'text', step: 'text', error_code: 'varchar', total_units: 'int8',
		attempt_count: 'int4', failed_at: 'timestamptz', error_stage: 'varchar', error_scope: 'varchar',
		error_position: 'int4', requires_review: 'bool', next_retry_at: 'timestamptz',
		created_at: 'timestamptz', last_progress_at: 'timestamptz', completed_at: 'timestamptz'
	},
	documents: {
		id: 'uuid', job_id: 'uuid', position: 'int4', source_file_id: 'int8', sha256: 'bytea',
		file_type: 'varchar', size_bytes: 'int8', zip_part: 'int4', archive_file_id: 'int8',
		bitrix_file_id: 'int8', original_pages: 'int4', characters: 'int8', calculated_pages: 'int4'
	},
	classifications: {
		document_id: 'uuid', page_from: 'int4', page_to: 'int4', document_no: 'int4', page_no: 'int4',
		kind: 'text', currency: 'text', language: 'text', model: 'varchar', prompt_version: 'varchar',
		tariff_version: 'varchar', tariff_units: 'int4', created_at: 'timestamptz'
	}
};

// Inspect the catalog instead of reading client records or issuing trial writes.
const metadata = `
	SELECT c.relname AS name, has_schema_privilege(n.oid, 'USAGE') AS usable,
		has_table_privilege(c.oid, 'SELECT') AS readable,
		has_table_privilege(c.oid, 'INSERT') AS insertable,
		has_table_privilege(c.oid, 'UPDATE') AS updatable,
		has_table_privilege(c.oid, 'DELETE') AS deletable,
		json_object_agg(a.attname, t.typname) AS columns
	FROM pg_catalog.pg_namespace n
	JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid
	JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
	JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
	WHERE n.nspname = 'as_dfc' AND c.relname = ANY($1::text[])
		AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
	GROUP BY n.oid, c.oid, c.relname`;

function settings(value) {
	const invalid = new Error('AS:DFC: проверьте AS_DFC_DATABASE_URL для локальной базы shift_automation.');
	if (!URL.canParse(value)) throw invalid;
	const url = new URL(value);
	if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
		!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
		url.username !== 'as_dfc_app' || !url.password || url.pathname !== '/shift_automation' ||
		url.search || url.hash) throw invalid;
	return { connectionString: value, connectionTimeoutMillis: 5000, query_timeout: 5000 };
}

export function queuePool(value) {
	const pool = new Pool({ ...settings(value), max: 4 });
	pool.on('error', () => console.error('AS:DFC: ошибка подключения к очереди'));
	return pool;
}

export async function verifyDatabase(value, ClientClass = Client) {
	const options = settings(value);
	let rows;
	try {
		const client = new ClientClass(options);
		try {
			await client.connect();
			({ rows } = await client.query(metadata, [Object.keys(columns)]));
		} finally {
			await client.end();
		}
	} catch (error) {
		// Never log the driver error, which may contain the connection string.
		if (['28P01', '28000'].includes(error.code)) throw new Error('AS:DFC: PostgreSQL отклонил вход as_dfc_app.');
		throw new Error('AS:DFC: не удалось подключиться к PostgreSQL или прочитать структуру таблиц.');
	}
	for (const [table, required] of Object.entries(columns)) {
		const row = rows.find(item => item.name === table);
		if (!row) throw new Error('AS:DFC: отсутствует таблица as_dfc.' + table);
		if (!row.usable) throw new Error('AS:DFC: требуется USAGE для схемы as_dfc.');
		const rights = { SELECT: row.readable, INSERT: row.insertable, UPDATE: row.updatable, DELETE: row.deletable };
		for (const [right, granted] of Object.entries(rights)) {
			if (!granted) throw new Error('AS:DFC: требуется ' + right + ' для as_dfc.' + table);
		}
		for (const [column, type] of Object.entries(required)) {
			if (row.columns[column] !== type) {
				throw new Error(`AS:DFC: as_dfc.${table}.${column} — ожидается ${type}, получено ${row.columns[column] ?? 'нет колонки'}`);
			}
		}
	}
}
