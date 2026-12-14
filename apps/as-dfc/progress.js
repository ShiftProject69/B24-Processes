import { extname } from 'node:path/posix';

// Store only known format labels. Arbitrary suffixes may contain personal data.
const extensions = new Set('pdf txt csv tsv mt940 sta 940 xml doc docx xls xlsx ods odt rtf jpg jpeg png heic heif tif tiff'.split(' '));

export function inventoryMetadata(inventory, parts) {
	const numbers = new Map(parts.map(({ name }, i) => [name, i + 1]));
	return inventory.map(row => {
		const ext = extname(row.path).slice(1).toLowerCase();
		const part = numbers.get(row.part);
		if (!part) throw new Error('В описи отсутствует номер ZIP');
		return {
			pos: row.position, source: String(row.sourceId), hash: row.sha256, size: row.size, part,
			format: row.mailBody ? 'mail_body' : extensions.has(ext) ? ext : 'unknown'
		};
	});
}

// Use the session holding the job lock. No transaction spans a Bitrix or model call.
export function documentProgress(db, jobId) {
	const ids = new Map();
	async function checkpoint(step, write) {
		await db.query('BEGIN');
		try {
			const changed = await write();
			const result = await db.query(`UPDATE as_dfc.jobs SET step=$2,
				last_progress_at=CASE WHEN $3 THEN now() ELSE last_progress_at END
				WHERE id=$1 AND status='active'`, [jobId, step, changed]);
			if (result.rowCount !== 1) throw new Error('Задание не активно');
			await db.query('COMMIT');
		} catch (error) {
			await db.query('ROLLBACK').catch(() => {});
			throw error;
		}
	}

	async function inventory(rows, parts) {
		const expected = inventoryMetadata(rows, parts);
		await checkpoint('uploading_archives', async () => {
			const { rows: saved } = await db.query(`SELECT id, position AS pos, source_file_id::text AS source,
				encode(sha256,'hex') AS hash, size_bytes::text AS size, zip_part AS part, file_type AS format
				FROM as_dfc.documents WHERE job_id=$1 ORDER BY position`, [jobId]);
			if (saved.length) {
				if (saved.length !== expected.length || saved.some((row, i) =>
					Object.keys(expected[i]).some(key => String(expected[i][key]) !== String(row[key])))) {
					throw new Error('Повторная опись расходится с сохранённой');
				}
				for (const row of saved) ids.set(row.pos, row.id);
				return false;
			}
			const { rows: inserted } = await db.query(`INSERT INTO as_dfc.documents
				(job_id,position,source_file_id,sha256,size_bytes,zip_part,file_type)
				SELECT $1, pos, source, decode(hash,'hex'), size, part, format FROM jsonb_to_recordset($2::jsonb)
				AS r(pos int, source bigint, hash text, size bigint, part int, format text)
				RETURNING id, position`, [jobId, JSON.stringify(expected)]);
			if (inserted.length !== expected.length) throw new Error('Опись записана не полностью');
			for (const row of inserted) ids.set(row.position, row.id);
			return true;
		});
	}

	async function uploaded(archive, number, fileId) {
		const column = archive ? 'archive_file_id' : 'bitrix_file_id';
		const key = archive ? 'zip_part' : 'position';
		await checkpoint(archive ? 'uploading_archives' : 'uploading_documents', async () => {
			const result = await db.query(`UPDATE as_dfc.documents SET ${column}=$3
				WHERE job_id=$1 AND ${key}=$2 AND ${column} IS DISTINCT FROM $3`, [jobId, number, fileId]);
			return result.rowCount > 0;
		});
	}

	function params(range) {
		const id = ids.get(range.position);
		if (!id) throw new Error('Позиция не найдена в описи');
		return [id, range.from, range.to, range.model, range.prompt, range.tariff];
	}

	async function load(range) {
		const { rows } = await db.query(`SELECT document_no, page_no, kind, currency, language
			FROM as_dfc.classifications WHERE document_id=$1 AND page_from=$2 AND page_to=$3
			AND model=$4 AND prompt_version=$5 AND tariff_version=$6 ORDER BY document_no, page_no`, params(range));
		if (!rows.length) return null;
		const documents = [];
		for (const row of rows) {
			if (row.document_no === documents.length + 1) {
				documents.push({ kind: row.kind, currency: row.currency, pages: [] });
			}
			const doc = documents[row.document_no - 1];
			if (!doc || doc.kind !== row.kind || doc.currency !== row.currency) throw new Error('Некорректный диапазон в базе');
			doc.pages.push({ number: row.page_no - range.from + 1, language: row.language });
		}
		return documents;
	}

	async function save(range, pages) {
		const values = params(range);
		await checkpoint('classifying', async () => {
			await db.query(`UPDATE as_dfc.documents SET original_pages=$2, characters=$3, calculated_pages=$4
				WHERE id=$1`, [values[0], range.originalPages, range.characters, range.calculatedPages]);
			await db.query(`INSERT INTO as_dfc.classifications (document_id,page_from,page_to,model,
				prompt_version,tariff_version,document_no,page_no,kind,currency,language,tariff_units)
				SELECT $1,$2,$3,$4,$5,$6,doc,page,kind,currency,language,units FROM jsonb_to_recordset($7::jsonb)
				AS r(doc int, page int, kind text, currency text, language text, units int)`,
				[...values, JSON.stringify(pages)]);
			return true;
		});
	}
	async function checkReport(model, { prompt, tariff }) {
		// Reports produced before this feature have no range rows. Keep their original verification path.
		const { rows } = await db.query(`SELECT c.document_id FROM as_dfc.documents d
			JOIN as_dfc.classifications c ON c.document_id=d.id
			WHERE d.job_id=$1 GROUP BY c.document_id
			HAVING NOT bool_or(c.model=$2 AND c.prompt_version=$3 AND c.tariff_version=$4) LIMIT 1`,
			[jobId, model, prompt, tariff]);
		if (rows.length) throw new Error('Версия расчёта рапорта изменилась');
	}
	return { inventory, uploaded, load, save, checkReport };
}
