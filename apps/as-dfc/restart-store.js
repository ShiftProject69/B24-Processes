// The serving connection holds the per-card advisory lock. No HTTP inside a transaction.
export function restartStore(db, job, update, connected) {
	// The per-card session lock prevents competing jobs while the connection is alive.
	function assertConnected() {
		if (!connected()) throw new Error('Потеряно соединение с очередью');
	}
	async function assertCurrent() {
		assertConnected();
		const { rows } = await db.query('SELECT id FROM as_dfc.jobs WHERE id=$1', [job.id]);
		if (!rows.length) throw new Error('Задание заменено');
	}

	async function pause() {
		await assertCurrent();
		await db.query(`UPDATE as_dfc.jobs SET status='interrupted',completed_at=NULL,
			step='publishing', requires_review=true,next_retry_at=NULL
			WHERE id=$1 AND (NOT requires_review OR (step IS NULL AND review_phase IS DISTINCT FROM 'paused'))`, [job.id]);
	}

	async function restart() {
		await assertCurrent();
		await db.query('BEGIN');
		try {
			const { rows:[old] } = await db.query(`SELECT j.card_id,j.report_ids,j.total_units,j.signal_pending,
				j.previous_archives || ARRAY(SELECT DISTINCT archive_file_id FROM as_dfc.documents
					WHERE job_id=j.id AND archive_file_id IS NOT NULL) AS archives,
				j.previous_documents || ARRAY(SELECT bitrix_file_id FROM as_dfc.documents
					WHERE job_id=j.id AND bitrix_file_id IS NOT NULL) AS documents
				FROM as_dfc.jobs j WHERE j.id=$1 AND requires_review AND review_phase='paused'
				AND last_progress_at > now()-interval '72 hours' FOR UPDATE`, [job.id]);
			if (!old) throw new Error('Возврат с ручной стадии не подтверждён');
			await db.query('DELETE FROM as_dfc.jobs WHERE id=$1', [job.id]);
			const { rows:[fresh] } = await db.query(`INSERT INTO as_dfc.jobs
				(card_id, review_phase, previous_archives, previous_documents, report_ids, total_units, signal_pending)
				VALUES ($1,'clearing',$2,$3,$4,$5,$6) RETURNING *`,
				[old.card_id, old.archives, old.documents, old.report_ids, old.total_units, old.signal_pending]);
			await db.query('COMMIT');
			Object.assign(job, fresh);
		} catch (error) {
			await db.query('ROLLBACK').catch(() => {});
			throw error;
		}
	}
	return {
		assertCurrent, assertConnected, pause, restart,
		recheck: () => db.query('UPDATE as_dfc.jobs SET signal_pending=true WHERE id=$1', [job.id]),
		cleared: () => update(`review_phase='running',previous_archives='{}',previous_documents='{}',
			report_ids='{}',total_units=NULL,last_progress_at=now()`),
		reportFile: fileId => update(`report_ids=array_append(report_ids,$2::bigint)`, fileId),
		recordTotal: units => update('total_units=$2', units)
	};
}
