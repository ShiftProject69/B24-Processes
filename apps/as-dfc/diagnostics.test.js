import test from 'node:test';
import assert from 'node:assert/strict';
import { atStage, failureInfo } from './diagnostics.js';
import { buildInventory } from './inventory.js';
import { classifyInventory } from './classify.js';
import { processJob } from './jobs.js';
import { sourceField } from './upload.js';
import { stageId, statusField } from './queue.js';

test('ошибка исходного архива требует проверки и не раскрывает имя или данные', async () => {
	const files = ['first.txt', 'private-client.zip'].map((name, id) => ({ id:id+1, name, data:Buffer.from('secret') }));
	const client = { DoRequest:async () => ({result:{item:{id:7, categoryId:395, stageId,
		[statusField]:10323, [sourceField]:files}}}) };
	let diagnosis;
	const store = { run:async (id, work) => work({ status:'waiting' }, {
		activate() {}, interrupt(code, info) { diagnosis = { code, ...info }; }
	}) };
	await assert.rejects(processJob(store, client, 7, () => buildInventory(files)));
	assert.equal(diagnosis.review, true);
	assert.equal(diagnosis.code, 'ARCHIVE_INVALID');
	assert.equal(diagnosis.scope, 'source');
	assert.equal(diagnosis.position, 2);
	assert.doesNotMatch(JSON.stringify(diagnosis), /secret|private/);
});

test('неизвестный формат, отказ сервиса и замечание модели дают разные решения', async () => {
	for (const [path, status, code, review] of [
		['a.unknown', 0, 'DOCUMENT_UNREADABLE', true],
		['b.txt', 429, 'RATE_LIMIT', false],
		['b.txt', 503, 'SERVICE_UNAVAILABLE', false],
		['b.txt', 403, 'ACCESS_DENIED', true],
		['b.txt', 200, 'REVIEW_REQUIRED', true]
	]) {
		await assert.rejects(classifyInventory([{ path, position:4 }], async () => Buffer.from('abc'), {
			stopOnReview:true, model:'test',
			createResponse:async () => {
				if (status !== 200) throw Object.assign(new Error('private'), { status });
				return { status:'completed', output:[{ type:'message', content:[{type:'output_text',
					text:JSON.stringify({ issues:['private'] })}] }] };
			}
		}), error => {
			const info = failureInfo(error);
			assert.equal(info.code, code);
			assert.equal(info.position, 4);
			assert.equal(info.review, review);
			assert.doesNotMatch(JSON.stringify(info), /private/);
			return true;
		});
	}
});

test('обрыв при передаче ZIP сохраняет этап части через вложенную ошибку', async () => {
	await assert.rejects(atStage('INVENTORY', async () => {
		try {
			await atStage('UPLOAD_ZIP', () => { throw new DOMException('private','TimeoutError'); },
				{ scope:'archive', position:3 });
		} catch (cause) {
			throw new Error('private', { cause });
		}
	}, { review:true }), error => {
		assert.deepEqual(failureInfo(error), {
			scope:'archive', position:3, code:'TIMEOUT', stage:'UPLOAD_ZIP', review:false
		});
		return true;
	});
});
