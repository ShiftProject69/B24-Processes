const stageId = 'DT1134_395:NEW';
const statusField = 'ufCrm233ShiftIntakeState';
const select = ['id', 'categoryId', 'stageId', statusField];

export function isReady(item) {
	return item?.stageId === stageId && Number(item.categoryId) === 395 && String(item[statusField]) === '10323';
}

export function createQueue({ client, ids, onReady, onError = step => console.error('AS:DFC failed', step) }) {
	const allowed = new Set(ids);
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
					const page = await list({ id });
					if (isReady(page.result.items[0])) await onReady(id);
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

	function enqueue(id) {
		if (!allowed.has(id)) return false;
		pending.add(id);
		if (!working) idle = drain();
		return true;
	}

	async function poll() {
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
