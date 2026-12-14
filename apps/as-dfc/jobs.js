import { createHash } from 'node:crypto';
import { isReady, stageId, nextStage } from './queue.js';
import { documentProgress } from './progress.js';
import { sourceVersion } from './upload.js';

const eligible = `status = 'waiting' OR
	(status IN ('active', 'interrupted') AND last_progress_at > now() - interval '72 hours')`;

// One submission per card. The partial unique index serializes simultaneous webhooks.
export function createJobStore(pool) {
	return {
		async accept(id) {
			const db = await pool.connect();
			try {
				await db.query('BEGIN');
				await db.query('SET LOCAL statement_timeout = 4000');
				// Wait for any in-flight cleanup before deciding whether the webhook needs a new row.
				await db.query('SELECT id FROM as_dfc.jobs WHERE card_id = $1 FOR UPDATE', [id]);
				await db.query(`DELETE FROM as_dfc.jobs WHERE card_id = $1 AND
					pg_try_advisory_xact_lock(-$1::bigint) AND
					((status IN ('interrupted','active') AND last_progress_at <= now() - interval '72 hours')
					OR (status = 'completed' AND completed_at <= now() - interval '72 hours'))`, [id]);
				await db.query(`INSERT INTO as_dfc.jobs (card_id)
					SELECT $1::bigint WHERE NOT EXISTS (SELECT 1 FROM as_dfc.jobs WHERE card_id = $1)
					ON CONFLICT DO NOTHING`, [id]);
				await db.query('COMMIT');
			} catch (error) {
				db.release(true); // Disconnect rolls back an unfinished transaction.
				throw error;
			}
			db.release();
		},
		async pending() {
			const { rows } = await pool.query(`SELECT card_id FROM as_dfc.jobs WHERE status = 'active' OR ${eligible}
				ORDER BY created_at, id`);
			return rows.map(row => Number(row.card_id));
		},
		async run(id, work) {
			// A session lock protects the worker without keeping a transaction open across HTTP calls.
			const db = await pool.connect();
			let lost = false;
			db.on('error', () => { lost = true; });
			try {
				const lock = await db.query('SELECT pg_try_advisory_lock(-$1::bigint) AS acquired', [id]);
				if (!lock.rows[0].acquired) return;
				// Only a disconnected worker can leave an active job without its lock.
				await db.query(`UPDATE as_dfc.jobs SET status = 'interrupted', error_code = 'EXPIRED'
					WHERE card_id = $1 AND status = 'active' AND last_progress_at <= now() - interval '72 hours'`, [id]);
				const { rows: [job] } = await db.query(`SELECT id, status, source_hash FROM as_dfc.jobs
					WHERE card_id = $1 AND (${eligible})`, [id]);
				if (!job) return;
				async function update(set, ...values) {
					if (lost) throw new Error('AS:DFC: потеряно соединение с очередью');
					const result = await db.query(`UPDATE as_dfc.jobs SET ${set} WHERE id = $1 AND status <> 'completed'`,
						[job.id, ...values]);
					if (result.rowCount !== 1) throw new Error('AS:DFC: задание изменилось');
				}
				await work(job, {
					progress: documentProgress(db, job.id),
					activate: (hash, item) => update(`status = 'active', step = 'preparing', error_code = NULL,
						source_hash = $2, submission_id = $3, submission_version = $4,
						last_progress_at = CASE WHEN source_hash IS NULL THEN now() ELSE last_progress_at END`,
						hash, item.ufCrm233ShiftSubmissionId, item.ufCrm233ShiftReportVersion),
					interrupt: code => update("status = 'interrupted', error_code = $2", code),
					complete: units => update(`status = 'completed', step = NULL, error_code = NULL,
						total_units = $2, completed_at = now(), last_progress_at = now()`, units)
				});
			} finally {
				db.release(true); // Closing the dedicated session releases its advisory lock.
			}
		}
	};
}

export async function processJob(store, client, id, onReady) {
	await store.run(id, async (job, save) => {
		let started = job.status !== 'waiting';
		try {
			const { result: { item } } = await client.DoRequest('crm.item.get', { entityTypeId: 1134, id });
			const finished = item?.stageId === nextStage && Boolean(job.source_hash);
			if (Number(item?.id) !== id || Number(item.categoryId) !== 395 ||
				(item.stageId !== stageId && !finished)) return await save.interrupt('STAGE_CHANGED');
			if (!isReady(item, finished ? nextStage : stageId)) {
				if (started) await save.interrupt('NOT_READY');
				return;
			}
			const version = sourceVersion(item);
			const hash = createHash('sha256').update(version).digest('hex');
			if (job.source_hash && job.source_hash !== hash) return await save.interrupt('SOURCE_CHANGED');
			await save.activate(hash, item);
			started = true;
			const result = await onReady(id, { version, finished, progress: save.progress });
			if (result?.stageId !== nextStage || !Number.isSafeInteger(result.units) || result.units < 0) {
				throw new Error('AS:DFC: не подтверждён результат');
			}
			await save.complete(result.units);
		} catch (error) {
			if (started) await save.interrupt('PROCESSING_FAILED');
			throw error;
		}
	});
}
