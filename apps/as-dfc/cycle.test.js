import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { openAIPilot } from './openai-pilot.js';
import { buildInventory } from './inventory.js';
import { createReports, readReportCalculation } from './reports.js';
import ExcelJS from 'exceljs';
import { createProcessingQueue, archiveField } from './processing-queue.js';
import { documentField, sourceField } from './upload.js';
import { nextStage, reportField, unitsField } from './publish.js';
import { webhookServer } from './webhook.js';
import { invoice, mixed, invoiceDoc, mixedDocs, answer } from './fixtures/classification.js';

import { pilotOptions } from './pilot-mode.js';

const start = 'DT1134_395:NEW';
const ref = id => ({ id, urlMachine: '/files/' + id });

function pilot(interrupt, review = false, classifier, validateInventory, sample) {
	const card = { id: 7, categoryId: 395, stageId: start, ufCrm233ShiftIntakeState: 10319, createdTime: '2026-12-11T03:00:00Z',
		[sourceField]: [ref(1), ref(2)], [documentField]: [], [archiveField]: [], [reportField]: [], [unitsField]: null };
	const files = new Map([[1, { name: 'invoice-eur.pdf', data: invoice }], [2, { name: 'mixed-documents.pdf', data: mixed }]]);
	if (sample) {
		files.clear();
		card[sourceField] = sample.inputs.map((file, index) => {
			files.set(index + 1, file);
			return ref(index + 1);
		});
	}
	const events = [];
	const statusUpdates = [];
	const errors = [];
	let offline = false;
	const client = { async DoRequest(method, args) {
		assert.equal(args.entityTypeId, 1134);
		if (offline) throw new Error('test outage');
		if (method === 'crm.item.list') return { result: { items: [structuredClone(card)] } };
		assert.equal(args.id, 7);
		if (method === 'crm.item.get') return { result: { item: structuredClone(card) } };
		assert.equal(method, 'crm.item.update');
		if (args.fields.ufCrm233DfcStatus) {
			statusUpdates.push(args.fields);
			Object.assign(card, args.fields);
			return { result: { item: structuredClone(card) } };
		}
		assert.equal(card.ufCrm233ShiftIntakeState, 10323);
		const [[field, value]] = Object.entries(args.fields);
		assert.equal(Object.keys(args.fields).length, 1);
		let step = field;
		if (Array.isArray(value)) {
			assert.deepEqual(value.slice(0, -1), card[field].map(({ id }) => ({ id })));
			const [name, encoded] = value.at(-1);
			if (interrupt === 'before-xlsx' && field === reportField && name.endsWith('.xlsx')) {
				interrupt = null;
				offline = true;
				events.push('xlsx-rejected');
				throw new Error('test outage before workbook storage');
			}
			const id = files.size + 1;
			files.set(id, { name, data: Buffer.from(encoded, 'base64') });
			card[field].push(ref(id));
			if (field === reportField) step = name.split('.').pop();
		} else card[field] = value;
		events.push(step);
		if (interrupt === step) { interrupt = null; offline = true; throw new Error('committed, response lost'); }
		return { result: { item: structuredClone(card) } };
	} };
	function queue({ ids, jobs } = { ids:[7] }) {
		return createProcessingQueue({ client, ids, jobs, write: true, portalUrl: 'https://test.invalid',
			validateInventory, partLimit: sample ? undefined : 1600, reconcileDelayMs: 0, onError: (step, id, error) => errors.push(error || new Error(step)),
			fetchClient: async url => {
				assert.equal(url.origin, 'https://test.invalid');
				const file = files.get(Number(url.pathname.split('/').pop()));
				return new Response(file.data, { headers: { 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.name) } });
			}, classification: { model: classifier?.model || 'test', createResponse: async request => {
				assert.equal(card[documentField].length, sample?.documentCount ?? 2);
				assert.equal(request.store, false);
				if (sample) {
					events.push('AI');
					return classifier.createResponse(request);
				}
				const bytes = Buffer.from(request.input[0].content[1].file_data.split(',')[1], 'base64');
				assert.ok(bytes.equals(invoice) || bytes.equals(mixed));
				events.push('AI');
				if (classifier) return classifier.createResponse(request);
				return answer({ documents: bytes.equals(invoice) ? [invoiceDoc] : mixedDocs, issues: review ? ['Unclear page'] : [] });
			} }
		});
	}
	return { card, queue, events, errors, files, statusUpdates, reconnect() { offline = false; } };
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
	p.card.ufCrm233ShiftSubmissionId = 'added-after-excel';
	p.card.ufCrm233ShiftReportVersion = 3;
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
	assert.equal(workbook.worksheets[0].getCell('B7').value, '—');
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

async function manualTrigger(queue) {
	const server = webhookServer({ queue, secret:'test' });
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	try {
		const response = await fetch('http://127.0.0.1:' + server.address().port + '/webhooks/as-dfc?id=7',
			{ method:'POST', headers:{ Authorization:'Bearer test' } });
		assert.equal(response.status, 202);
		await queue.whenIdle();
	} finally {
		await new Promise(resolve => server.close(resolve));
	}
}

test('обрыв до сохранения Excel: повторный вебхук повторяет классификацию без дублей файлов', async () => {
	const p = pilot('before-xlsx');
	p.card.ufCrm233ShiftIntakeState = 10323;
	await manualTrigger(p.queue({}));
	assert.equal(p.errors.length, 1);
	assert.deepEqual(p.events, [archiveField, archiveField, documentField, documentField, 'AI', 'AI', 'xlsx-rejected']);
	assert.equal(p.card.stageId, start);
	assert.equal(p.card[unitsField], null);
	assert.deepEqual(p.card[reportField], []);
	const archives = structuredClone(p.card[archiveField]);
	const documents = structuredClone(p.card[documentField]);
	const before = p.events.length;

	p.reconnect();
	const restarted = p.queue({});
	await restarted.poll();
	await restarted.whenIdle();
	assert.equal(p.events.length, before);
	await manualTrigger(restarted);
	assert.deepEqual(p.events.slice(before), ['AI', 'AI', 'xlsx', 'pdf', unitsField, 'stageId']);
	assert.deepEqual(p.card[archiveField], archives);
	assert.deepEqual(p.card[documentField], documents);
	assert.equal(p.card[reportField].length, 2);
	assert.equal(p.card[unitsField], 9);
	assert.equal(p.card.stageId, nextStage);

	const completed = structuredClone(p.card);
	const events = p.events.slice();
	await manualTrigger(restarted);
	assert.deepEqual(p.card, completed);
	assert.deepEqual(p.events, events);
	assert.equal(p.errors.length, 1);
});

test('ручной вебхук восстанавливает сохранённый Excel после перезапуска без списка ID', async () => {
	const p = pilot('xlsx');
	p.card.ufCrm233ShiftIntakeState = 10323;
	await manualTrigger(p.queue({}));
	assert.equal(p.errors.length, 1);
	assert.equal(p.card.stageId, start);
	assert.equal(p.card[unitsField], null);
	assert.equal(p.card[reportField].length, 1);
	const workbookId = p.card[reportField][0].id;
	assert.match(p.files.get(workbookId).name, /\.xlsx$/);
	assert.equal(p.events.filter(event => event === 'AI').length, 2);
	const before = p.events.slice();
	p.reconnect();
	const restarted = p.queue({});
	await restarted.poll();
	await restarted.whenIdle();
	assert.deepEqual(p.events, before);
	await manualTrigger(restarted);
	assert.deepEqual(p.events.slice(before.length), ['pdf', unitsField, 'stageId']);
	assert.equal(p.card[unitsField], 9);
	assert.equal(p.card.stageId, nextStage);
	assert.equal(p.card[reportField][0].id, workbookId);
	assert.equal(p.card[reportField].length, 2);
	const completed = structuredClone(p.card);
	await manualTrigger(restarted);
	assert.deepEqual(p.card, completed);
	assert.deepEqual(p.events.slice(before.length), ['pdf', unitsField, 'stageId']);
	assert.equal(p.errors.length, 1);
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

for (const unknown of [false, true]) {
	test('смешанная карточка: ' + (unknown ? 'неизвестный формат блокирует публикацию' : 'сверка всех позиций и переход стадии'), async () => {
		const sheet = new ExcelJS.Workbook();
		sheet.addWorksheet('Opis').addRow(['Opis kosztów']);
		const body = 'Przesyłam fakturę.';
		const mail = ['MIME-Version: 1.0','Content-Type: multipart/mixed; boundary=x','',
			'--x','Content-Type: text/plain; charset=UTF-8','',body,'--x','Content-Type: application/pdf',
			'Content-Disposition: attachment; filename="invoice.pdf"','Content-Transfer-Encoding: base64','',
			invoice.toString('base64'),'--x--',''].join('\r\n');
		const inputs = [
			{ name:'bundle.pdf', data:mixed },
			{ name:'table.xlsx', data:await sheet.xlsx.writeBuffer() },
			{ name:'photo.jpg', data:await readFile(new URL('./fixtures/photo-invoice.jpg', import.meta.url)) },
			{ name:'bank.mt940', data:Buffer.from(':20:TEST\n:86:Opłata') },
			{ name:'mail.eml', data:Buffer.from(mail) }
		];
		if (unknown) inputs.push({name:'extra.unknown', data:Buffer.from('unknown synthetic file')});
		const paths = ['0001/bundle.pdf','0002/table.xlsx','0003/photo.jpg','0004/bank.mt940',
			'0005/mail.eml/body.txt','0005/mail.eml/0001/invoice.pdf'];
		const onePage = {kind:'other', currency:null, pages:[{number:1, language:'pl'}]};
		const cases = [
			['input_file',mixed,mixedDocs], ['input_text',{ name:'Opis', rows:[{row:1,from:1,to:1,cells:{A1:'Opis kosztów'}}] },[onePage]],
			['input_image',null,[{...invoiceDoc,pages:onePage.pages}]],
			['input_text',':20:TEST\n:86:Opłata',[{...onePage,kind:'statement'}]],
			['input_text',body,[onePage]], ['input_file',invoice,[invoiceDoc]]
		];
		let calls = 0;
		const {classification} = openAIPilot({AS_DFC_OPENAI_API_KEY:'test'}, async (_, init) => {
			const request = JSON.parse(init.body);
			const [type, material, documents] = cases[calls++];
			const content = request.input[0].content;
			assert.equal(content.length,2);
			assert.equal(content[1].type,type);
			assert.match(request.instructions,/Классифицируй бухгалтерские документы/);
			if (type === 'input_file') assert.deepEqual(Buffer.from(content[1].file_data.split(',')[1],'base64'),material);
			if (type === 'input_image') assert.match(content[1].image_url,/^data:image\/jpeg;base64,/);
			if (type === 'input_text') assert.deepEqual(JSON.parse(content[1].text),[material]);
			if (material === body) assert.match(request.instructions,/Это текст письма/);
			return Response.json(answer({documents,issues:[]}));
		});
		const inventory = await buildInventory(inputs.map((file,i) => ({...file,id:i+1})));
		assert.deepEqual(inventory.map(row => row.path), unknown ? [...paths,'0006/extra.unknown'] : paths);
		const p = pilot(null,false,classification,undefined,{inputs,documentCount:inventory.length});
		p.card.ufCrm233ShiftIntakeState = 10323;
		const queue = p.queue();
		queue.enqueue(7);
		await queue.whenIdle();
		if (p.errors.length && !unknown) throw p.errors[0];
		assert.equal(calls,6);
		if (unknown) {
			assert.ok(p.files.get(p.card[documentField].at(-1).id).data.equals(inputs.at(-1).data));
			assert.equal(p.errors.length,1);
			assert.deepEqual(p.card[reportField],[]);
			assert.equal(p.card[unitsField],null);
			assert.equal(p.card.stageId,start);
			return;
		}
		assert.equal(p.card.stageId,nextStage);
		assert.equal(p.card[unitsField],16);
		const [xlsx,pdf] = p.card[reportField].map(f => p.files.get(f.id).data);
		const book = new ExcelJS.Workbook();
		await book.xlsx.load(xlsx);
		const registry = book.getWorksheet('Pliki - Files');
		assert.equal(book.worksheets[0].getCell('B5').result,16);
		assert.deepEqual(paths.map((_,i) => registry.getCell('A'+(i+2)).value),paths);
		assert.deepEqual(paths.map((_,i) => registry.getCell('D'+(i+2)).result),[7,2,2,1,2,2]);
		const restored = await readReportCalculation(xlsx, inventory);
		assert.deepEqual((await createReports(restored,book.created)).pdf,pdf);
	});
}

test('сохранённый вебхук после перезапуска и потери ответа второй стадии не повторяет записи и ИИ', async () => {
	const p = pilot('stageId');
	let job;
	const jobs = {
		async accept(id) { job ??= { id, status: 'waiting' }; },
		async pending() { return job && job.status !== 'completed' ? [job.id] : []; },
		async run(id, work) {
			if (!job || job.status === 'completed') return;
			assert.equal(id, job.id);
			await work(job, {
				activate(hash) { Object.assign(job, { status: 'active', source_hash: hash }); },
				interrupt(code) { Object.assign(job, { status: 'interrupted', code }); },
				complete(units) { Object.assign(job, { status: 'completed', units }); }
			});
		}
	};
	const first = p.queue({ jobs });
	await Promise.all([first.enqueue(7), first.enqueue(7)]);
	await first.whenIdle();
	assert.equal(job.status, 'waiting');
	assert.equal(p.card.ufCrm233DfcStatus, 10335);
	assert.deepEqual(p.events, []);
	p.card.ufCrm233ShiftIntakeState = 10323;
	const second = p.queue({ jobs });
	await second.poll();
	await second.whenIdle();
	assert.equal(p.card.stageId, nextStage);
	assert.equal(job.status, 'interrupted');
	assert.equal(p.events.filter(e => e === 'AI').length, 2);
	const events = [...p.events];
	p.reconnect();
	const third = p.queue({ jobs });
	const total = p.card[unitsField];
	p.card[unitsField] = total + 1;
	await third.poll();
	await third.whenIdle();
	assert.equal(job.status, 'interrupted');
	p.card[unitsField] = total;
	await third.poll();
	await third.whenIdle();
	assert.equal(job.status, 'completed', p.errors.at(-1)?.message);
	assert.equal(job.units, 9);
	assert.equal(p.card.ufCrm233DfcStatus, 10345);
	assert.ok(p.statusUpdates.some(f => f.ufCrm233DfcProgress === 'Проверено документов 2 из 2'));
	const updates = p.statusUpdates.length;
	await third.enqueue(7);
	await third.whenIdle();
	assert.equal(p.statusUpdates.length, updates);
	assert.deepEqual(p.events, events);
});

test('с сохранёнными диапазонами до Excel обрыв не повторяет ни загрузки, ни ИИ', async () => {
	const p = pilot('before-xlsx');
	p.card.ufCrm233ShiftIntakeState = 10323;
	const saved = new Map();
	const uploads = new Map();
	const progress = {
		inventory(rows) { assert.equal(rows.length, 2); },
		uploaded(archive, pos, id) {
			const key = [archive,pos].join('/');
			if (uploads.has(key)) assert.equal(uploads.get(key), id);
			uploads.set(key,id);
		},
		load(range) { return saved.get(JSON.stringify(range)); },
		save(range, rows) {
			const docs = [];
			for (const { doc, kind, currency, page, language } of rows) {
				docs[doc-1] ??= { kind, currency, pages: [] };
				docs[doc-1].pages.push({ number: page, language });
			}
			saved.set(JSON.stringify(range), docs);
		}
	};
	const job = { status:'waiting' };
	const jobs = {
		async accept() {},
		async pending() { return [7]; },
		async run(id, work) {
			await work(job, { progress,
				activate(hash) { job.status = 'active'; job.source_hash = hash; },
				interrupt() { job.status = 'interrupted'; },
				complete(units) { job.status = 'completed'; job.units = units; }
			});
		}
	};
	await manualTrigger(p.queue({ jobs }));
	assert.equal(job.status, 'interrupted');
	assert.equal(uploads.size, 4);
	assert.equal(saved.size, 2);
	assert.equal(p.events.at(-1), 'xlsx-rejected');
	p.card.ufCrm233ShiftSubmissionId = 'late';
	p.card.ufCrm233ShiftReportVersion = 2;
	const before = p.events.length;
	p.reconnect();
	const next = p.queue({ jobs });
	await next.poll();
	await next.whenIdle();
	assert.deepEqual(p.events.slice(before), ['xlsx','pdf',unitsField,'stageId']);
	assert.equal(job.units, 9);
	assert.equal(p.events.filter(e => e === 'AI').length, 2);
});

test('сводка карточки: один ZIP и один PDF дают три позиции, шесть страниц и семь единиц', async () => {
	const { PDFDocument } = await import('pdf-lib');
	const { default:yazl } = await import('yazl');
	const { buffer } = await import('node:stream/consumers');
	const { createHash } = await import('node:crypto');
	const { ruleVersions } = await import('./classify.js');
	async function pdf(n) {
		const doc = await PDFDocument.create();
		for (let i=0; i<n; i++) doc.addPage();
		return Buffer.from(await doc.save());
	}
	const zip = new yazl.ZipFile();
	zip.addBuffer(invoice, 'Faktury/FV-18.pdf');
	zip.addBuffer(await pdf(2), 'Umowy/Umowa.pdf');
	zip.end();
	const inputs = [{ name:'Grudzień.zip', data:await buffer(zip.outputStream) },
		{ name:'Wyciąg.pdf', data:await pdf(1) }];
	const replies = [invoiceDoc,
		{ kind:'contract', currency:null, pages:[{number:1,language:'pl'},{number:2,language:'pl'}] },
		{ kind:'statement', currency:null, pages:[{number:1,language:'pl'}] }];
	const p = pilot('xlsx', false, {
		createResponse:async () => answer({ documents:[replies.shift()], issues:[] })
	}, undefined, { inputs, documentCount:3 });
	p.card.ufCrm233ShiftIntakeState = 10323;
	p.card.ufCrm233ShiftReportVersion = 3;
	const queue = p.queue();
	await queue.poll();
	await queue.whenIdle();
	assert.equal(p.events.at(-1), 'xlsx');
	p.card.ufCrm233ShiftReportVersion = 4;
	p.reconnect();
	const retry = p.queue();
	await retry.poll();
	await retry.whenIdle();
	assert.equal(p.events.filter(e => e === 'AI').length, 3);
	assert.equal(p.card[unitsField], 7);
	assert.equal(p.card.stageId, nextStage);
	const [xlsx, report] = p.card[reportField].map(r => p.files.get(r.id).data);
	const book = new ExcelJS.Workbook();
	await book.xlsx.load(xlsx);
	const sheet = book.worksheets[0];
	assert.deepEqual([sheet.getCell('B2').value, sheet.getCell('B3').value, sheet.getCell('B4').result, sheet.getCell('B5').result], [3,3,6,7]);
	const hash = createHash('sha256').update(JSON.stringify(['1','2'])).digest('hex');
	assert.deepEqual([6,7,8,9,10].map(i => sheet.getCell('B'+i).value), ['7','3',hash,ruleVersions.tariff,2]);
	const inventory = await buildInventory(inputs.map((file,i) => ({...file,id:i+1})));
	const restored = await readReportCalculation(xlsx, inventory);
	const regenerated = await createReports(restored, book.created);
	assert.deepEqual(regenerated.pdf, report);
	assert.deepEqual(regenerated.xlsx, xlsx);
});

test('восемь ставок: 8 PDF, 10 страниц, 18 единиц и одна ставка за три страницы фактуры', () => checkEightRates(false));
test('SHIFT: 9 вложений, 8 в ZIP и в рапортах, восстановление после Excel без повторной классификации',
	() => checkEightRates(true));

async function checkEightRates(shift) {
	const { eightRateInputs } = await import('./fixtures/eight-rates.js');
	const inputs = await eightRateInputs();
	const expected = [1, 2, 2, 4, 1, 2, 2, 4];
	const pageCounts = [1, 3, 1, 1, 1, 1, 1, 1];
	const labels = [
		['invoice', 'PLN', 'pl'], ['invoice', 'EUR', 'other'],
		['contract', null, 'pl'], ['contract', null, 'other'],
		['statement', null, 'pl'], ['statement', null, 'other'],
		['other', null, 'pl'], ['other', null, 'other']
	];
	const seen = new Set();
	const p = pilot(shift ? 'xlsx' : null, false, { createResponse: async request => {
		const bytes = Buffer.from(request.input[0].content[1].file_data.split(',')[1], 'base64');
		const i = inputs.findIndex(file => file.data.equals(bytes));
		assert.ok(i >= 0 && !seen.has(i));
		seen.add(i);
		const [kind, currency, language] = labels[i];
		const pages = Array.from({ length: pageCounts[i] }, (_, j) => ({ number: j + 1, language }));
		return answer({ documents: [{ kind, currency, pages }], issues: [] });
	} }, undefined, { inputs, documentCount: 8 });
	p.card.ufCrm233ShiftIntakeState = 10323;
	if (shift) {
		p.files.set(9, { name:'Accounting report.pdf', data:invoice });
		p.card[sourceField].splice(3, 0, ref(9));
		p.card.ufCrm233ShiftIntakeJournal = JSON.stringify({ receipts:{ pdf:9 } });
	}
	const queue = p.queue();
	await queue.poll();
	await queue.whenIdle();
	if (shift) {
		assert.equal(p.events.at(-1), 'xlsx', p.errors[0]?.stack);
		assert.equal(p.errors.length, 1);
		p.reconnect();
		const retry = p.queue();
		await retry.poll();
		await retry.whenIdle();
		assert.equal(p.errors.length, 1, p.errors[1]?.stack);
		assert.equal(p.card[sourceField].length, 9);
		assert.equal(p.card[sourceField][3].id, 9);
		assert.equal(p.card[archiveField].length, 1);
		const zip = await (await import('yauzl')).default.fromBufferPromise(p.files.get(p.card[archiveField][0].id).data);
		const names = [];
		try {
			for await (const entry of zip.eachEntry()) names.push(entry.fileName);
		} finally { zip.close(); }
		assert.deepEqual(names, inputs.map((f,i) => String(i+1).padStart(4,'0') + '/' + f.name));
	} else if (p.errors.length) throw p.errors[0];
	assert.equal(seen.size, 8);
	assert.equal(p.card.stageId, nextStage);
	assert.equal(p.card[unitsField], 18);
	const [xlsx, pdf] = p.card[reportField].map(r => p.files.get(r.id).data);
	const book = new ExcelJS.Workbook();
	await book.xlsx.load(xlsx);
	const [summary, files, lines] = book.worksheets;
	assert.deepEqual([summary.getCell('B2').value, summary.getCell('B3').value,
		summary.getCell('B4').result, summary.getCell('B5').result], [8, 8, 10, 18]);
	assert.equal(summary.getCell('B10').value, 8);
	assert.equal(files.rowCount, 9);
	assert.equal(lines.rowCount, 9);
	for (const [i, units] of expected.entries()) {
		const path = String(i + 1).padStart(4, '0') + '/' + inputs[i].name;
		const f = files.getRow(i + 2), r = lines.getRow(i + 2);
		assert.deepEqual([f.getCell(1).value, f.getCell(3).value, f.getCell(4).result], [path, pageCounts[i], units]);
		assert.deepEqual([r.getCell(1).value, r.getCell(4).value, r.getCell(6).value, r.getCell(7).value, r.getCell(8).result],
			[path, i === 1 ? '1, 2, 3' : '1', 1, units, units]);
	}
	const inventory = await buildInventory(inputs.map((file, i) => ({ ...file, id: i + 1 })));
	const restored = await readReportCalculation(xlsx, inventory);
	assert.deepEqual((await createReports(restored, book.created)).pdf, pdf);
}

test('составной PDF, переводы и две копии: повтор после Excel не удваивает начисления', async () => {
	const { complexRateInputs } = await import('./fixtures/eight-rates.js');
	const inputs = await complexRateInputs();
	const doc = (kind, language, ...numbers) => ({
		kind, currency: kind === 'invoice' ? 'EUR' : null,
		pages: numbers.map(number => ({ number, language }))
	});
	const bill = doc('invoice', 'other', 1);
	const labels = [
		[doc('invoice', 'other', 1, 2, 3), doc('invoice', 'other', 4),
			doc('contract', 'pl', 5), doc('statement', 'pl', 6)],
		[doc('contract', 'pl', 1)], [doc('contract', 'other', 1)], [bill], [bill]
	];
	let calls = 0;
	const p = pilot('xlsx', false, { createResponse: async request => {
		const i = calls++;
		assert.ok(Buffer.from(request.input[0].content[1].file_data.split(',')[1], 'base64').equals(inputs[i].data));
		return answer({ documents: labels[i], issues: [] });
	} }, undefined, { inputs, documentCount: 5 });
	p.card.ufCrm233ShiftIntakeState = 10323;
	const queue = p.queue();
	await queue.poll();
	await queue.whenIdle();
	assert.equal(p.events.at(-1), 'xlsx');
	assert.equal(p.card.stageId, start);
	assert.equal(p.card[unitsField], null);
	p.reconnect();
	const retry = p.queue();
	await retry.poll();
	await retry.whenIdle();
	assert.equal(p.errors.length, 1);
	assert.equal(calls, 5);
	assert.equal(p.card.stageId, nextStage);
	assert.equal(p.card[unitsField], 17);
	assert.equal(p.card[documentField].length, 5);
	assert.equal(p.card[reportField].length, 2);
	const [xlsx, pdf] = p.card[reportField].map(r => p.files.get(r.id).data);
	const book = new ExcelJS.Workbook();
	await book.xlsx.load(xlsx);
	const [summary, files, lines] = book.worksheets;
	assert.deepEqual([summary.getCell('B2').value, summary.getCell('B3').value,
		summary.getCell('B4').result, summary.getCell('B5').result], [5, 8, 10, 17]);
	assert.deepEqual(inputs.map((_, i) => files.getCell('D' + (i + 2)).result), [7, 2, 4, 2, 2]);
	assert.notEqual(files.getCell('A5').value, files.getCell('A6').value);
	assert.equal(lines.rowCount, 9);
	assert.deepEqual(Array.from({ length: 8 }, (_, i) => lines.getCell('H' + (i + 2)).result), [2, 2, 2, 1, 2, 4, 2, 2]);
	assert.deepEqual([2, 3, 4, 5].map(i => lines.getCell('D' + i).value), ['1, 2, 3', '4', '5', '6']);
	assert.match(lines.getCell('E6').value, /Page in Polish/);
	assert.match(lines.getCell('E7').value, /Non-Polish page/);
	const inventory = await buildInventory(inputs.map((file, i) => ({ ...file, id: i + 1 })));
	const restored = await readReportCalculation(xlsx, inventory);
	assert.deepEqual((await createReports(restored, book.created)).pdf, pdf);
});

test('нечитаемый скан после фактуры: замечание модели блокирует частичный итог и оба рапорта', async () => {
	const { default: sharp } = await import('sharp');
	const data = await sharp({ create: { width: 640, height: 900, channels: 3, background: '#eeeeee' } }).png().toBuffer();
	const inputs = [{ name: '01.pdf', data: invoice }, { name: '02.png', data }];
	const types = [];
	const p = pilot(null, false, { createResponse: async request => {
		const type = request.input[0].content[1].type;
		types.push(type);
		return answer(type === 'input_image' ? { documents: [], issues: ['Unreadable page'] }
			: { documents: [invoiceDoc], issues: [] });
	} }, undefined, { inputs, documentCount: 2 });
	p.card.ufCrm233ShiftIntakeState = 10323;
	const queue = p.queue();
	await queue.poll();
	await queue.whenIdle();
	assert.deepEqual(types, ['input_file', 'input_image']);
	assert.equal(p.errors.length, 1);
	assert.match(p.errors[0].message, /ручной проверки/);
	assert.equal(p.card[documentField].length, 2);
	assert.equal(p.card[unitsField], null);
	assert.deepEqual(p.card[reportField], []);
	assert.equal(p.card.stageId, start);
});
