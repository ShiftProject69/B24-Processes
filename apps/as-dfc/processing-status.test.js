import test from 'node:test';
import assert from 'node:assert/strict';
import { processJob } from './jobs.js';
import { statusWriter, manualStage } from './processing-status.js';
import { atStage } from './diagnostics.js';
import { stageId, statusField, nextStage } from './queue.js';
import { sourceField } from './upload.js';

function setup() {
	const item = { id:7, categoryId:395, stageId, [statusField]:10323, [sourceField]:[{ id:22 }] };
	const writes = [];
	const job = { status:'waiting' };
	const retry = new Date('2026-12-16T13:02:01Z');
	const client = {
		async DoRequest(method, { fields }) {
			if (method === 'crm.item.get') return { result:{ item:structuredClone(item) } };
			assert.equal(method, 'crm.item.update');
			writes.push(fields);
			if (fields.stageId && client.reject) throw new Error('offline');
			Object.assign(item, fields);
			if (fields.stageId) throw new Error('lost response');
		}
	};
	const store = { run: async (id, work) => work(job, {
		activate(hash) { job.source_hash = hash; job.status = 'active'; },
		interrupt(code, info) {
			Object.assign(job, { status:'interrupted', requires_review:info.review, error_code:code,
				error_scope:info.scope, error_position:info.position, pending:info.publishReview });
			return info.review ? null : retry;
		},
		reviewSent() { job.pending = false; },
		complete() { job.status = 'completed'; }
	}) };
	const run = work => processJob(store, client, 7, work, statusWriter(client, 7));
	return { item, writes, job, run, client, retry };
}

const fail = status => atStage('INVENTORY', () => {
	throw Object.assign(new Error('secret file'), { status });
}, { code:'ARCHIVE_INVALID', scope:'source', position:2, review:true });

test('ожидание, очередь, временный отказ, сброс причины и даты, готовность', async () => {
	const { item, writes, job, run, retry } = setup();
	item[statusField] = null;
	await run(assert.fail);
	item[statusField] = 10323;
	await assert.rejects(run(() => fail(503)));
	assert.equal(item.stageId, stageId);
	assert.equal(Date.parse(item.ufCrm233DfcNextRetry), retry.getTime());
	assert.match(item.ufCrm233DfcIssue, /недоступен/);
	await run(async () => {
		assert.equal(item.ufCrm233DfcIssue, '');
		assert.equal(item.ufCrm233DfcNextRetry, '');
		item.stageId = nextStage;
		return { stageId:nextStage, units:4 };
	});
	assert.equal(job.status, 'completed');
	assert.deepEqual(writes.map(f => f.ufCrm233DfcStatus), [10335,10337,10339,10341,10339,10345]);
	assert.ok(writes.every(f => Number.isFinite(Date.parse(f.ufCrm233DfcUpdated))));
});

test('причина и ручная стадия одной записью, потеря ответа не дублирует переход', async () => {
	const { item, writes, job, run } = setup();
	await assert.rejects(run(() => fail(400)));
	assert.equal(job.pending, false);
	assert.equal(item.stageId, manualStage);
	assert.equal(item.ufCrm233DfcStatus, 10343);
	assert.match(item.ufCrm233DfcIssue, /Вложение № 2.*архив/);
	assert.doesNotMatch(JSON.stringify(writes), /secret/);
	assert.equal(item.ufCrm233DfcNextRetry, '');
	assert.equal(writes.filter(f => f.stageId).length, 1);
});

test('после недоступности портала повторяется только доставка ручного статуса', async () => {
	const { client, item, job, run } = setup();
	client.reject = true;
	await assert.rejects(run(() => fail(400)));
	assert.equal(job.pending, true);
	assert.equal(item.stageId, stageId);
	client.reject = false;
	await run(assert.fail);
	assert.equal(job.pending, false);
	assert.equal(item.stageId, manualStage);
	assert.match(item.ufCrm233DfcIssue, /Вложение № 2/);
});

test('смена стадии или вложений во время запроса исключает запоздалый переход', async () => {
	for (const change of [{ stageId:manualStage }, { [sourceField]:[{ id:33 }] }]) {
		const { item, writes, run } = setup();
		await assert.rejects(run(() => {
			Object.assign(item, change);
			return fail(400);
		}));
		assert.equal(writes.length, 2);
		await run(assert.fail);
		assert.equal(writes.length, 2);
	}
});
