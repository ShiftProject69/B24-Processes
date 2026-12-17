import { restartStore } from './restart-store.js';
import { confirmManual, sameCard, hasOutputs, clearOutputs } from './restart.js';
import { failureStatus, manualStage, states } from './processing-status.js';
import { atStage, failureInfo } from './diagnostics.js';
import { createHash } from 'node:crypto';
import { isReady, stageId, nextStage } from './queue.js';
import { documentProgress } from './progress.js';
import { InvalidShiftJournal, sourceVersion } from './upload.js';

// A paused job can still owe CRM a notification. Only publish its status, never reprocess files.
const pendingReview = `requires_review AND step = 'publishing' AND status = 'interrupted'
	AND last_progress_at > now() - interval '72 hours'`;
const eligible = `(${pendingReview}) OR NOT requires_review AND (next_retry_at IS NULL OR next_retry_at <= now())
	AND (status = 'waiting' OR
	(status IN ('active', 'interrupted') AND last_progress_at > now() - interval '72 hours'))`;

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
				// A webhook is a request to check CRM, never permission to restart.
				await db.query('UPDATE as_dfc.jobs SET signal_pending=true WHERE card_id=$1', [id]);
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
			const { rows } = await pool.query(`SELECT card_id FROM as_dfc.jobs WHERE status = 'active' OR signal_pending OR ${eligible}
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
				await db.query(`UPDATE as_dfc.jobs SET status = 'interrupted', error_code = 'EXPIRED',
					failed_at=now(), error_stage='RECOVERY', error_position=NULL, error_scope=NULL, next_retry_at=NULL
					WHERE card_id = $1 AND status = 'active' AND last_progress_at <= now() - interval '72 hours'`, [id]);
				const { rows: [job] } = await db.query(`SELECT id, status, source_hash, next_retry_at, requires_review,
					error_code, error_scope, error_position, review_phase, signal_pending, step,
					(next_retry_at > now()) AS deferred
					FROM as_dfc.jobs WHERE card_id=$1 AND ((${eligible}) OR
						(signal_pending AND (status='waiting' OR
						coalesce(completed_at,last_progress_at) > now()-interval '72 hours')))`, [id]);
				if (!job) return;
				async function update(set, ...values) {
					if (lost) throw new Error('AS:DFC: потеряно соединение с очередью');
					const result = await db.query(`UPDATE as_dfc.jobs SET ${set} WHERE id = $1 AND status <> 'completed' RETURNING next_retry_at`,
						[job.id, ...values]);
					if (result.rowCount !== 1) throw new Error('AS:DFC: задание изменилось');
					return result.rows?.[0]?.next_retry_at;
				}
				if (job.signal_pending) await db.query('UPDATE as_dfc.jobs SET signal_pending=false WHERE id=$1', [job.id]);
				const controls = restartStore(db, job, update, () => !lost);
				await work(job, {
					...controls,
					get progress() { return documentProgress(db, job.id); },
					activate: (hash, item) => update(`status = 'active', step = 'preparing', attempt_count=attempt_count+1, next_retry_at=NULL,
						source_hash = $2, submission_id = $3, submission_version = $4,
						last_progress_at = CASE WHEN source_hash IS NULL THEN now() ELSE last_progress_at END`,
						hash, item.ufCrm233ShiftSubmissionId, item.ufCrm233ShiftReportVersion),
					interrupt: (code, info = {}) => update(`status=CASE WHEN $3 THEN 'interrupted' ELSE $4 END,
						step=CASE WHEN $9 THEN 'publishing' WHEN $3 THEN NULL ELSE step END,
						error_code=$2, requires_review=$3, failed_at=now(), error_stage=$5,
						error_scope=$6, error_position=$7, attempt_count=attempt_count+$8,
						next_retry_at=CASE WHEN $3 THEN NULL ELSE now()+interval '5 minutes' END`,
						code, info.review ?? false, info.waiting ? 'waiting' : 'interrupted',
						info.stage ?? 'CHECK_CARD', info.scope ?? null, info.position ?? null, info.beforeStart ? 1 : 0, info.publishReview ?? false),
					reviewSent: () => update("step=NULL,review_phase='paused'"),
					wait: () => update('next_retry_at=NULL'),
					complete: units => update(`status = 'completed', step = NULL, next_retry_at=NULL,
						total_units = $2, completed_at = now(), last_progress_at = now()`, units)
				});
			} finally {
				db.release(true); // Closing the dedicated session releases its advisory lock.
			}
		}
	};
}

const hashVersion = version => createHash('sha256').update(version).digest('hex');

export async function processJob(store, client, id, onReady, report) {
	await store.run(id, async (job, save) => {
		const read = async () => (await client.DoRequest('crm.item.get', { entityTypeId:1134, id })).result.item;
		let initial;
		// A failed inspection must not erase a paused/completed state or change a retry deadline.
		if (job.requires_review || job.status === 'completed' || job.deferred) {
			try {
				initial = await read();
			} catch (error) {
				await save.recheck?.();
				throw error;
			}
			if (!sameCard(initial, id)) return;
			if (initial.stageId === manualStage && save.pause) {
				return confirmManual(initial, save, report);
			}
			if (job.status === 'completed' || job.deferred || initial.stageId !== stageId) return;
			if (job.requires_review) {
				if (job.review_phase === 'paused' && !job.step && Number(initial.ufCrm233DfcStatus) === states.review) {
					await save.restart();
				} else {
					if (job.step !== 'publishing' && save.restart) return;
					const current = job.error_code === 'SHIFT_JOURNAL_INVALID' ? undefined : sourceVersion(initial);
					if (current !== undefined && job.source_hash && job.source_hash !== hashVersion(current)) return;
					const info = { review:true, scope:job.error_scope, position:job.error_position };
					if (report && await report(failureStatus(job.error_code, info), current)) await save.reviewSent();
					return;
				}
			}
		}
		let activated = false;
		let version;
		let finished = false;
		async function interrupt(code, info) {
			const publishReview = Boolean(report && info.review && !finished);
			const retry = await save.interrupt(code, { ...info, publishReview });
			if (!report || finished) return;
			try {
				const sent = await report(failureStatus(code, info, retry), version);
				if (sent && publishReview) await save.reviewSent();
			} catch {
				// The original diagnosis stays intact. A pending manual transition is retried on poll.
				console.error('AS:DFC: не удалось подтвердить состояние карточки', id);
			}
		}
		const waiting = job.status === 'waiting';
		try {
			const item = initial ?? await atStage('CHECK_CARD', read, { code:'CARD_READ_FAILED' });
			if (save.pause && sameCard(item, id) && item.stageId === manualStage) {
				return confirmManual(item, save, report);
			}
			finished = item?.stageId === nextStage && Boolean(job.source_hash);
			if (Number(item?.id) !== id || Number(item.categoryId) !== 395 ||
				(item.stageId !== stageId && !finished)) return await save.interrupt('STAGE_CHANGED', { review:true, beforeStart:true });
			const first = save.restart && waiting && !job.review_phase && !job.source_hash;
			const status = Number(item.ufCrm233DfcStatus);
			const known = !status || status === states.waiting ||
				(status === states.retry && Boolean(job.error_code));
			if (first && status === states.review) {
				// After expiry only CRM remembers the pause. Record the return before
				// a Waiting for Documents update can replace Manual Review Required.
				await save.beginClearing();
			} else if (first && (!known || hasOutputs(item))) {
				return interrupt('OUTPUT_CONFLICT', { review:true, beforeStart:true });
			}
			if (!isReady(item, finished ? nextStage : stageId)) {
				if (!waiting) await interrupt('NOT_READY', { beforeStart:true });
				else {
					if (job.next_retry_at) await save.wait();
					await report?.({ state:'waiting', progress:'Ожидание документов' });
				}
				return;
			}
			version = sourceVersion(item);
			if (save.restart && version === '[]') return interrupt('EMPTY_SOURCE', { review:true, beforeStart:true });
			const hash = hashVersion(version);
			if (job.source_hash && job.source_hash !== hash) return interrupt('SOURCE_CHANGED', { review:true, beforeStart:true });
			async function show(state, progress) {
				await save.assertCurrent?.();
				if (report && !await report({ state, progress }, version)) throw new Error('Состояние карточки изменилось');
			}
			await save.activate(hash, item);
			activated = true;
			if (waiting) await show('queued', 'Комплект готов к обработке');
			const showProgress = finished || !report ? undefined : text => show('processing', text);
			await showProgress?.('Подготовка и загрузка документов');
			const beforeUpload = job.review_phase === 'clearing'
				? () => atStage('RESET', () => clearOutputs({ client, id, version, save }), { code:'RESET_FAILED' })
				: undefined;
			const result = await onReady(id, { version, finished, progress:save.progress, showProgress,
				beforeUpload, assertCurrent:save.assertCurrent, assertConnected:save.assertConnected,
				reportFile:save.reportFile, recordTotal:save.recordTotal });
			if (result?.stageId !== nextStage || !Number.isSafeInteger(result.units) || result.units < 0) {
				throw new Error('AS:DFC: не подтверждён результат');
			}
			await show('completed', 'Расчёт и рапорты подтверждены');
			await save.complete(result.units);
		} catch (error) {
			if (save.pause && !finished) {
				const latest = await read().catch(() => null);
				if (sameCard(latest, id) && latest.stageId === manualStage) {
					return confirmManual(latest, save, report);
				}
			}
			const info = error instanceof InvalidShiftJournal
				? { code:'SHIFT_JOURNAL_INVALID', stage:'CHECK_CARD', review:true }
				: failureInfo(error);
			await interrupt(info?.code ?? 'PROCESSING_FAILED', {
				...info, stage: info?.stage ?? (activated ? 'PROCESSING' : 'CHECK_CARD'),
				waiting: waiting && !activated, beforeStart: !activated
			});
			throw error;
		}
	});
}
