const hour = 60 * 60 * 1000;

// One statement and ON DELETE CASCADE keep all three tables consistent.
// Filter and lock the expired rows before trying the worker's per-card lock.
export async function cleanupExpired(pool) {
	const result = await pool.query(`
		WITH expired AS MATERIALIZED (
			SELECT id, card_id FROM as_dfc.jobs
			WHERE (status = 'completed' AND completed_at <= now() - interval '72 hours')
			   OR (status = 'interrupted' AND last_progress_at <= now() - interval '72 hours')
			FOR UPDATE SKIP LOCKED
		)
		DELETE FROM as_dfc.jobs j USING expired e
		WHERE j.id = e.id AND pg_try_advisory_xact_lock(-e.card_id)`);
	return result.rowCount;
}

export function startCleanup(pool, onError = () => console.error('AS:DFC: ошибка очистки PostgreSQL')) {
	let running = false;
	async function run() {
		if (running) return;
		running = true;
		try {
			await cleanupExpired(pool);
		} catch {
			// A later pass retries the same predicate, even if the previous reply was lost.
			onError();
		} finally {
			running = false;
		}
	}
	void run();
	return setInterval(run, hour);
}
