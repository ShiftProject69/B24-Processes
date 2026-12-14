import test from 'node:test';
import assert from 'node:assert/strict';
import { invoice, mixed, invoiceDoc, mixedDocs, answer } from './fixtures/classification.js';
import { classifyPackage } from './classify.js';
import { createFileUploader, sourceField, documentField } from './upload.js';
import { archiveField } from './processing-queue.js';
import { createPublisher, reportField, unitsField, nextStage } from './publish.js';

const inputs = [{ id: 1, name: 'invoice-eur.pdf', data: invoice }, { id: 2, name: 'mixed-documents.pdf', data: mixed }];
const responses = [[invoiceDoc], mixedDocs];
const result = await classifyPackage(inputs, { model: 'test', createResponse: async () => answer({ documents: responses.shift(), issues: [] }) });
async function setup() {
	const files = new Map(inputs.map(f => [f.id, f]));
	files.set(3, { name: 'manual.txt', data: Buffer.from('keep') });
	const card = { id: 7, categoryId: 395, stageId: 'DT1134_395:NEW', ufCrm233ShiftIntakeState: 10323,
		createdTime: '2026-12-11T03:00:00+01:00', [sourceField]: [{ id: 1 }, { id: 2 }],
		[documentField]: [], [archiveField]: [], [reportField]: [{ id: 3 }], [unitsField]: null };
	const writes = [];
	const api = { card, files, writes, async readFile(ref) { return files.get(ref.id); },
		async DoRequest(method, args) {
			assert.equal(args.entityTypeId, 1134);
			assert.equal(args.id, 7);
			if (api.offline) throw new Error('offline');
			if (method === 'crm.item.get') return { result: { item: structuredClone(card) } };
			assert.equal(method, 'crm.item.update');
			const [[field, value]] = Object.entries(args.fields);
			assert.equal(Object.keys(args.fields).length, 1);
			const step = field === reportField ? value.at(-1)[0].split('.').pop() : field;
			api.fault?.(step, 'before');
			if (Array.isArray(value)) {
				assert.deepEqual(value.slice(0, -1), card[field]);
				const [name, encoded] = value.at(-1);
				const id = files.size + 1;
				files.set(id, { name, data: Buffer.from(encoded, 'base64') });
				card[field].push({ id });
			} else card[field] = value;
			writes.push(step);
			api.fault?.(step, 'after');
			return { result: { item: structuredClone(card) } };
		} };
	const uploaded = await createFileUploader({ client: api, readFile: api.readFile, zipField: archiveField })(7);
	writes.length = 0;
	return { api, uploaded, run: () => createPublisher({ client: api, readFile: api.readFile, reconcileDelayMs: 0 })(7, uploaded, result) };
}

for (const timing of ['before', 'after']) {
	test('восстановить публикацию после обрыва ' + timing + ' каждой операции', async () => {
		for (const stop of ['xlsx', 'pdf', unitsField, 'stageId']) {
			const { api, run } = await setup();
			api.fault = (step, when) => {
				if (step === stop && when === timing) { api.offline = true; throw new Error('lost'); }
			};
			await assert.rejects(run());
			api.offline = false;
			api.fault = undefined;
			await run();
			await run();
			assert.deepEqual(api.writes, ['xlsx', 'pdf', unitsField, 'stageId']);
			assert.equal(api.card[unitsField], 9);
			assert.equal(api.card.stageId, nextStage);
			assert.equal(api.card[reportField].length, 3);
		}
	});
}

test('несовпадение записанного итога блокирует переход', async () => {
	const { api, run } = await setup();
	api.fault = (step, when) => { if (step === unitsField && when === 'after') api.card[unitsField] = 8; };
	await assert.rejects(run());
	assert.equal(api.card.stageId, 'DT1134_395:NEW');
});

test('пропажа подтверждённого документа блокирует публикацию', async () => {
	const { api, run } = await setup();
	api.card[documentField].pop();
	await assert.rejects(run());
	assert.deepEqual(api.writes, []);
});

test('изменённый PDF после записи числа блокирует перевод стадии', async () => {
	const { api, run } = await setup();
	api.fault = (step, when) => {
		if (step === unitsField && when === 'after') api.files.get(api.card[reportField].at(-1).id).data = Buffer.from('changed');
	};
	await assert.rejects(run(), /Конфликт/);
	assert.equal(api.card.stageId, 'DT1134_395:NEW');
});

test('потеря одного ответа на каждой операции подтверждается без повторной записи', async () => {
	const { api, run } = await setup();
	api.fault = (_, when) => { if (when === 'after') throw new Error('timeout'); };
	assert.deepEqual(await run(), { stageId: nextStage, units: 9 });
	assert.deepEqual(api.writes, ['xlsx', 'pdf', unitsField, 'stageId']);
});

test('сводка из другой карточки, отправки или версии тарифа блокирует публикацию', async () => {
	const { reportContext } = await import('./publish.js');
	const { api, uploaded } = await setup();
	const context = reportContext(7, api.card);
	for (const change of [{ cardId:'8' }, { attachments:3 }, { fingerprint:'0'.repeat(64) }, { tariff:'old' }]) {
		await assert.rejects(createPublisher({ client:api, readFile:api.readFile })(7, uploaded,
			{ ...result, context:{ ...context, ...change } }), /Сводка/);
	}
	assert.deepEqual(api.writes, []);
});
