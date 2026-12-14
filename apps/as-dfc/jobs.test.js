import test from 'node:test';
import assert from 'node:assert/strict';
import { createJobStore, processJob } from './jobs.js';
import { createQueue, stageId, nextStage, statusField } from './queue.js';
import { sourceField } from './upload.js';

function fakePool(query) {
	const released = [];
	return {
		released, query,
		async connect() {
			return { query, on() {}, release(destroy) { released.push(Boolean(destroy)); } };
		}
	};
}

test('повтор после потери подтверждения COMMIT не заменяет задание', async () => {
	const saved = new Set();
	let lost = true;
	const pool = fakePool(async (sql, args) => {
		if (sql.startsWith('INSERT')) {
			assert.match(sql, /ON CONFLICT DO NOTHING/);
			assert.deepEqual(args, [17]);
			saved.add(args[0]);
		}
		if (sql === 'COMMIT' && lost) {
			lost = false;
			throw new Error('lost response');
		}
	});
	const jobs = createJobStore(pool);
	const started = [];
	const queue = createQueue({ jobs, runJob: async id => started.push(id) });
	await assert.rejects(queue.enqueue(17), /lost response/);
	assert.deepEqual(started, []);
	assert.equal(await queue.enqueue(17), true);
	await queue.whenIdle();
	assert.deepEqual(started, [17]);
	assert.equal(saved.size, 1);
	assert.deepEqual(pool.released, [true, false]);
});

test('занятое задание пропускается, соединение освобождается даже при ошибке', async () => {
	let busy = true;
	const pool = fakePool(async sql => {
		if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: !busy }] };
		if (sql.startsWith('SELECT id')) return { rows: [{ id: 'job', status: 'waiting' }] };
		return { rowCount: 1 };
	});
	const jobs = createJobStore(pool);
	await jobs.run(17, () => assert.fail('занято'));
	busy = false;
	await assert.rejects(jobs.run(17, async (job, save) => {
		await save.interrupt('STAGE_CHANGED');
		throw new Error('interrupted');
	}), /interrupted/);
	assert.deepEqual(pool.released, [true, true]);
});

test('после 73 часов ожидания восстанавливается только ID из очереди, даже после сбоя чтения', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: 1 });
	const item = { id: 17, categoryId: 395, stageId, [statusField]: 10319, [sourceField]: [{ id: 5 }] };
	const other = { ...item, id: 18, [statusField]: 10323 };
	const reads = [];
	const client = { async DoRequest(method, args) {
		assert.equal(method, 'crm.item.get');
		reads.push(args.id);
		return { result: { item: args.id === 17 ? item : other } };
	} };
	let offline = false;
	const job = { status: 'waiting' };
	const jobs = {
		async pending() {
			if (offline) throw new Error('offline');
			return job.status === 'completed' ? [] : [17];
		},
		async run(id, work) {
			await work(job, {
				activate(hash) { job.status = 'active'; job.source_hash = hash; },
				complete() { job.status = 'completed'; }
			});
		}
	};
	const failures = [];
	const ready = [];
	const queue = () => createQueue({ jobs, onError: step => failures.push(step),
		runJob: id => processJob(jobs, client, id, async card => {
			ready.push(card);
			return { stageId: nextStage, units: 9 };
		}) });
	async function poll(q) { await q.poll(); await q.whenIdle(); }
	await poll(queue());
	t.mock.timers.tick(73 * 3600000);
	const restarted = queue();
	offline = true;
	await poll(restarted);
	offline = false;
	await poll(restarted);
	assert.equal(job.status, 'waiting');
	assert.deepEqual(ready, []);
	item[statusField] = 10323;
	await poll(restarted);
	await poll(restarted);
	assert.deepEqual(failures, ['read-jobs']);
	assert.deepEqual(reads, [17, 17, 17]);
	assert.deepEqual(ready, [17]);
	assert.equal(job.status, 'completed');
});

test('после обрыва изменение полей SHIFT допустимо, замена файла блокирует обработку', async () => {
	const item = { id: 17, categoryId: 395, stageId, [statusField]: 10323,
		ufCrm233ShiftReportVersion: 1, [sourceField]: [{ id: 5 }] };
	const client = { async DoRequest() { return { result: { item } }; } };
	const job = { status: 'waiting' };
	const jobs = { async run(id, work) {
		await work(job, {
			activate(hash) { job.source_hash = hash; job.status = 'active'; },
			interrupt(code) { job.code = code; job.status = 'interrupted'; }
		});
	} };
	await assert.rejects(processJob(jobs, client, 17, async () => { throw new Error('outage'); }), /outage/);
	assert.equal(job.code, 'PROCESSING_FAILED');
	item.ufCrm233ShiftReportVersion++;
	item.ufCrm233ShiftSubmissionId = 'new';
	await assert.rejects(processJob(jobs, client, 17, async () => { throw new Error('again'); }), /again/);
	item[sourceField] = [{ id: 6 }];
	await processJob(jobs, client, 17, () => assert.fail('изменились файлы'));
	assert.equal(job.code, 'SOURCE_CHANGED');
});
