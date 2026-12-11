import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createQueue, startPolling } from './queue.js';

const item = id => ({ id, categoryId: 395, stageId: 'DT1134_395:NEW', ufCrm233ShiftIntakeState: 10323 });
function portal(rows) {
	const reads = [];
	return {
		reads,
		async DoRequest(method, { entityTypeId, filter }) {
			assert.equal(method, 'crm.item.list');
			assert.equal(entityTypeId, 1134);
			reads.push(filter);
			const items = rows.filter(r => filter.id ? r.id === filter.id : r.id > filter['>id']);
			return { result: { items: items.slice(0, 50) }, next: items.length > 50 ? 50 : undefined };
		}
	};
}

test('ранний вебхук, стартовый обход и готовность на пятиминутном тике', async t => {
	const row = item(1);
	row.ufCrm233ShiftIntakeState = 10319;
	const ready = [];
	const client = portal([row]);
	const queue = createQueue({ client, ids: [1], onReady: id => ready.push(id) });
	queue.enqueue(1);
	await tick();
	t.mock.timers.enable({ apis: ['setInterval'] });
	const timer = startPolling(queue);
	await tick();
	row.ufCrm233ShiftIntakeState = '10323';
	t.mock.timers.tick(299999);
	await tick();
	assert.deepEqual(ready, []);
	t.mock.timers.tick(1);
	await tick();
	assert.deepEqual(ready, [1]);
	clearInterval(timer);
});

test('занятый обработчик не мешает обходу страниц, повторы объединяются, стадия перепроверяется', async () => {
	const rows = Array.from({ length: 51 }, (_, n) => item(n + 1));
	const client = portal(rows);
	let release;
	const busy = new Promise(resolve => { release = resolve; });
	const ready = [];
	const queue = createQueue({ client, ids: rows.map(r => r.id), onReady: async id => {
		ready.push(id);
		if (id === 1) await busy;
	} });
	queue.enqueue(1);
	queue.enqueue(1);
	await queue.poll();
	assert.deepEqual(ready, [1]);
	rows[1].stageId = 'moved';
	rows[2].ufCrm233ShiftIntakeState = 10321;
	assert.equal(queue.enqueue(100), false);
	release();
	await tick();
	assert.deepEqual(ready, [1, ...rows.slice(3).map(r => r.id)]);
});

test('сервер ждёт вебхук и опрашивает только полученные ID до готовности', async () => {
	const waiting = item(2);
	waiting.ufCrm233ShiftIntakeState = 10319;
	const client = portal([item(1), waiting]);
	const processed = [];
	const queue = createQueue({ client, onReady: id => processed.push(id) });
	await queue.poll();
	assert.deepEqual(client.reads, []);
	assert.equal(queue.enqueue(2), true);
	await queue.whenIdle();
	await queue.poll();
	await queue.whenIdle();
	assert.deepEqual(processed, []);
	waiting.ufCrm233ShiftIntakeState = 10323;
	await queue.poll();
	await queue.whenIdle();
	await queue.poll();
	await queue.whenIdle();
	assert.deepEqual(processed, [2]);
	assert.deepEqual(client.reads, [{ id: 2 }, { id: 2 }, { id: 2 }]);
});
