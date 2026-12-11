import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import ExcelJS from 'exceljs';
import { createProcessingQueue, archiveField } from './processing-queue.js';
import { documentField, sourceField } from './upload.js';
import { nextStage, reportField, unitsField } from './publish.js';
import { webhookServer } from './webhook.js';
import { invoice, mixed, invoiceDoc, mixedDocs, answer } from './fixtures/classification.js';

import { pilotOptions } from './pilot-mode.js';

const start = 'DT1134_395:NEW';
const ref = id => ({ id, urlMachine: '/files/' + id });

function pilot(interrupt, review = false, classifier, validateInventory) {
	const card = { id: 7, categoryId: 395, stageId: start, ufCrm233ShiftIntakeState: 10319, createdTime: '2026-12-11T03:00:00Z',
		[sourceField]: [ref(1), ref(2)], [documentField]: [], [archiveField]: [], [reportField]: [], [unitsField]: null };
	const files = new Map([[1, { name: 'invoice-eur.pdf', data: invoice }], [2, { name: 'mixed-documents.pdf', data: mixed }]]);
	const events = [];
	const errors = [];
	let offline = false;
	const client = { async DoRequest(method, args) {
		assert.equal(args.entityTypeId, 1134);
		if (offline) throw new Error('test outage');
		if (method === 'crm.item.list') return { result: { items: [structuredClone(card)] } };
		assert.equal(args.id, 7);
		if (method === 'crm.item.get') return { result: { item: structuredClone(card) } };
		assert.equal(method, 'crm.item.update');
		assert.equal(card.ufCrm233ShiftIntakeState, 10323);
		const [[field, value]] = Object.entries(args.fields);
		assert.equal(Object.keys(args.fields).length, 1);
		let step = field;
		if (Array.isArray(value)) {
			assert.deepEqual(value.slice(0, -1), card[field].map(({ id }) => ({ id })));
			const [name, encoded] = value.at(-1);
			const id = files.size + 1;
			files.set(id, { name, data: Buffer.from(encoded, 'base64') });
			card[field].push(ref(id));
			if (field === reportField) step = name.split('.').pop();
		} else card[field] = value;
		events.push(step);
		if (interrupt === step) { interrupt = null; offline = true; throw new Error('committed, response lost'); }
		return { result: { item: structuredClone(card) } };
	} };
	function queue() {
		return createProcessingQueue({ client, ids: [7], write: true, portalUrl: 'https://test.invalid',
			validateInventory, partLimit: 1600, reconcileDelayMs: 0, onError: (step, id, error) => errors.push(error || new Error(step)),
			fetchClient: async url => {
				assert.equal(url.origin, 'https://test.invalid');
				const file = files.get(Number(url.pathname.split('/').pop()));
				return new Response(file.data, { headers: { 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.name) } });
			}, classification: { model: classifier?.model || 'test', createResponse: async request => {
				assert.equal(card[documentField].length, 2);
				assert.equal(request.store, false);
				const bytes = Buffer.from(request.input[0].content[1].file_data.split(',')[1], 'base64');
				assert.ok(bytes.equals(invoice) || bytes.equals(mixed));
				events.push('AI');
				if (classifier) return classifier.createResponse(request);
				return answer({ documents: bytes.equals(invoice) ? [invoiceDoc] : mixedDocs, issues: review ? ['Unclear page'] : [] });
			} }
		});
	}
	return { card, queue, events, errors, files, reconnect() { offline = false; } };
}

test('от HTTP-вебхука до второй стадии после потери ответа XLSX и нового экземпляра очереди', async t => {
	const live = process.argv.includes('--live-openai');
	const fixture = await pilotOptions({ AS_DFC_WRITE: 'true', AS_DFC_CLASSIFICATION: 'fixture' });
	const classifier = live ? (await import('./fixtures/openai.js')).fixtureOpenAI : fixture.classification;
	if (live) assert.equal(classifier.model, 'gpt-5.4-mini');
	const p = pilot('xlsx', false, classifier, fixture.validateInventory);
	const first = p.queue();
	const server = webhookServer({ queue: first, secret: 'test' });
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => new Promise(resolve => server.close(resolve)));
	const response = await fetch('http://127.0.0.1:' + server.address().port + '/webhooks/as-dfc?id=7',
		{ method: 'POST', headers: { Authorization: 'Bearer test' } });
	assert.equal(response.status, 202);
	await first.whenIdle();
	assert.deepEqual(p.events, []);
	p.card.ufCrm233ShiftIntakeState = 10323;
	await first.poll();
	await first.whenIdle();
	assert.equal(p.card.stageId, start);
	assert.equal(p.card[unitsField], null);
	if (p.events.at(-1) !== 'xlsx' && p.errors.length) throw p.errors[0];
	assert.equal(p.events.at(-1), 'xlsx');
	assert.equal(p.errors.length, 1);
	p.reconnect();
	const restarted = p.queue();
	await restarted.poll();
	await restarted.whenIdle();
	if (p.errors.length > 1) throw p.errors[1];
	assert.equal(p.card.stageId, nextStage);

	assert.deepEqual(p.events, [archiveField, archiveField, documentField, documentField, 'AI', 'AI', 'xlsx', 'pdf', unitsField, 'stageId']);
	const [xlsx,pdf] = p.card[reportField].map(({ id }) => p.files.get(id));
	const workbook = new ExcelJS.Workbook();
	await workbook.xlsx.load(xlsx.data);
	const total = workbook.worksheets[0].getCell('B5').result;
	assert.equal(total, p.card[unitsField]);
	assert.equal(pdf.data.subarray(0, 5).toString(), '%PDF-');
	if (live) {
		const registry = workbook.getWorksheet('Pliki - Files');
		const fileUnits = [2, 3].map(n => registry.getCell('D' + n).result);
		const text = execFileSync('pdftotext', ['-layout', '-', '-'], { input: pdf.data, encoding: 'utf8' });
		console.log('Итог XLSX:', total, 'Единицы по файлам:', fileUnits, 'PDF:', text.match(/Total tariff units:\s*\d+/u)?.[0]);
		assert.deepEqual(fileUnits, [2, 7]);
		assert.match(text, /Suma jednostek\s*\/\s*Total tariff units:\s*9\b/u);
	}
	assert.equal(total, 9);
	restarted.enqueue(7);
	await restarted.whenIdle();
	assert.equal(p.events.length, 10);
});

test('спорная классификация оставляет карточку на первой стадии без публикации', async () => {
	const p = pilot(null, true);
	p.card.ufCrm233ShiftIntakeState = 10323;
	const queue = p.queue();
	await queue.poll();
	await queue.whenIdle();
	assert.ok(p.events.includes('AI'));
	assert.deepEqual(p.card[reportField], []);
	assert.equal(p.card[unitsField], null);
	assert.equal(p.card.stageId, start);
});

test('повреждённая книга после обрыва не допускает публикацию итога', async () => {
	const p = pilot('xlsx');
	p.card.ufCrm233ShiftIntakeState = 10323;
	const queue = p.queue();
	await queue.poll();
	await queue.whenIdle();
	const report = p.card[reportField][0];
	p.files.get(report.id).data = Buffer.from('damaged');
	p.reconnect();
	const retry = p.queue();
	const before = [...p.events];
	await retry.poll();
	await retry.whenIdle();
	assert.deepEqual(p.events, before);
	assert.equal(p.card[unitsField], null);
	assert.equal(p.card.stageId, start);
	assert.equal(p.errors.length, 2);
});

test('пилот Б24 отклоняет постороннее вложение до первой записи', async () => {
	const fixture = await pilotOptions({ AS_DFC_WRITE: 'true', AS_DFC_CLASSIFICATION: 'fixture' });
	const p = pilot(null, false, fixture.classification, fixture.validateInventory);
	p.files.get(1).data = Buffer.from('another document');
	p.card.ufCrm233ShiftIntakeState = 10323;
	const queue = p.queue();
	await queue.poll();
	await queue.whenIdle();
	assert.deepEqual(p.events, []);
	assert.match(p.errors[0].message, /синтетических PDF/);
	assert.equal(p.card.stageId, start);
	assert.deepEqual(await pilotOptions({}), { write: false });
	assert.deepEqual(await pilotOptions({ AS_DFC_WRITE: 'true' }), { write: true });
	await assert.rejects(pilotOptions({ AS_DFC_CLASSIFICATION: 'fixture' }));
	await assert.rejects(pilotOptions({ AS_DFC_WRITE: 'true', AS_DFC_CLASSIFICATION: 'typo' }));
});
