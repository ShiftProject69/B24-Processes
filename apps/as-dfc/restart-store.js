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
			const { rows:[old] } = await db.query(`DELETE FROM as_dfc.jobs
				WHERE id=$1 AND requires_review AND review_phase='paused'
				AND last_progress_at > now()-interval '72 hours' RETURNING card_id,signal_pending`, [job.id]);
			if (!old) throw new Error('Возврат с ручной стадии не подтверждён');
			const { rows:[fresh] } = await db.query(`INSERT INTO as_dfc.jobs
				(card_id, review_phase, signal_pending) VALUES ($1,'clearing',$2) RETURNING *`,
				[old.card_id, old.signal_pending]);
			await db.query('COMMIT');
			Object.assign(job, fresh);
		} catch (error) {
			await db.query('ROLLBACK').catch(() => {});
			throw error;
		}
	}
	return {
		assertCurrent, assertConnected, pause, restart,
		async beginClearing() {
			await update("review_phase='clearing'");
			job.review_phase = 'clearing';
		},
		recheck: () => db.query('UPDATE as_dfc.jobs SET signal_pending=true WHERE id=$1', [job.id]),
		cleared: () => update(`review_phase='running',previous_archives='{}',previous_documents='{}',
			report_ids='{}',total_units=NULL,last_progress_at=now()`),
		reportFile: fileId => update(`report_ids=array_append(report_ids,$2::bigint)`, fileId),
		recordTotal: units => update('total_units=$2', units)
	};
}
