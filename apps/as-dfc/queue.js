export const stageId = 'DT1134_395:NEW';
export const statusField = 'ufCrm233ShiftIntakeState';
const select = ['id', 'categoryId', 'stageId', statusField];

export const nextStage = 'DT1134_395:UC_CCDW7E';

export function isReady(item, expectedStage = stageId) {
	return item?.stageId === expectedStage && Number(item.categoryId) === 395 && String(item[statusField]) === '10323';
}

export function createQueue({ client, ids, jobs, runJob, onReady, onError = step => console.error('AS:DFC failed', step) }) {
	const allowed = ids ? new Set(ids) : null;
	const waiting = new Set();
	const pending = new Set();
	let working = false;
	let idle = Promise.resolve();
	let polling = false;

	const list = filter => client.DoRequest('crm.item.list', {
		entityTypeId: 1134, select, filter, order: { id: 'ASC' }
	});

	async function drain() {
		working = true;
		try {
			for (const id of pending) {
				try {
					if (jobs) {
						await runJob(id);
						continue;
					}
					const page = await list({ id });
					const item = page.result.items.find(row => Number(row.id) === id);
					if (isReady(item)) {
						await onReady(id);
						waiting.delete(id);
					} else if (item?.stageId !== stageId || Number(item.categoryId) !== 395) {
						waiting.delete(id);
					}
				} catch (error) {
					onError('check-card', id, error);
				} finally {
					pending.delete(id);
				}
			}
		} finally {
			working = false;
		}
	}

	function schedule(id) {
		if (!Number.isSafeInteger(id) || id < 1 || (allowed && !allowed.has(id))) return false;
		if (!allowed && !jobs) waiting.add(id);
		pending.add(id);
		if (!working) idle = drain();
		return true;
	}

	function enqueue(id) {
		if (!jobs) return schedule(id);
		if (!Number.isSafeInteger(id) || id < 1) return false;
		return jobs.accept(id).then(() => schedule(id));
	}

	async function poll() {
		if (jobs) {
			if (polling) return;
			polling = true;
			try {
				for (const id of await jobs.pending()) schedule(id);
			} catch {
				onError('read-jobs');
			} finally {
				polling = false;
			}
			return;
		}
		if (!allowed) {
			for (const id of waiting) enqueue(id);
			return;
		}
		if (polling) return;
		polling = true;
		try {
			let cursor = 0;
			while (true) {
				const page = await list({ categoryId: 395, stageId, '@id': ids, '>id': cursor });
				const items = page.result.items;
				for (const item of items) {
					if (isReady(item)) enqueue(Number(item.id));
				}
				if (page.next == null) break;
				const last = Number(items.at(-1)?.id);
				if (!Number.isSafeInteger(last) || last <= cursor) throw new Error('Invalid page cursor');
				cursor = last;
			}
		} catch {
			onError('crm.item.list');
		} finally {
			polling = false;
		}
	}

	return { enqueue, poll, whenIdle: () => idle };
}

export function startPolling(queue) {
	void queue.poll();
	return setInterval(() => void queue.poll(), 5 * 60 * 1000);
}
