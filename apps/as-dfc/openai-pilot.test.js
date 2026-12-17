import test from 'node:test';
import assert from 'node:assert/strict';
import { openAIPilot } from './openai-pilot.js';
import { classifyPackage } from './classify.js';
import { buffer } from 'node:stream/consumers';
import ExcelJS from 'exceljs';
import yazl from 'yazl';
import { createReports, readReportCalculation } from './reports.js';
import { invoice, invoiceDoc, answer, pages } from './fixtures/classification.js';
import { pilotOptions } from './pilot-mode.js';

test('серверный режим требует запись и отдельный ключ, запрос с пустым PDF отклоняется', async () => {
	const env = { AS_DFC_CLASSIFICATION: 'openai', AS_DFC_WRITE: 'true', AS_DFC_OPENAI_API_KEY: 'test' };
	await assert.rejects(pilotOptions({ ...env, AS_DFC_WRITE: 'false' }));
	await assert.rejects(pilotOptions({ ...env, ADS_IDOC_OPENAI_API_KEY: 'test' }));
	const { classification } = await pilotOptions(env);
	assert.equal(classification.model, 'gpt-5.4-mini');
	const pilot = openAIPilot(env, () => assert.fail('unexpected external request'));
	await assert.rejects(pilot.classification.createResponse({ store: false, input: [{ content: [
		{ type: 'input_text' }, { type: 'input_file', file_data: 'data:application/pdf;base64,' }
	] }] }), /Некорректный файловый запрос/);
});

test('три серверные настройки включают OpenAI, явный off сохраняет файловый режим', async () => {
	const env = { AS_DFC_WRITE: 'true', AS_DFC_OPENAI_API_KEY: 'test', AS_DFC_WEBHOOK_SECRET: 'hook' };
	assert.equal((await pilotOptions(env)).classification.model, 'gpt-5.4-mini');
	assert.deepEqual(await pilotOptions({ ...env, AS_DFC_CLASSIFICATION: 'off' }), { write: true });
	assert.deepEqual(await pilotOptions({ ...env, AS_DFC_WRITE: 'false' }), { write: false });
});

test('OpenAI получает каждый PDF входной описи, включая Accounting report, в наборах из одного и шести', async () => {
	for (const count of [1, 6]) {
		const attachments = Array.from({ length: count }, (_, i) => ({
			id: i + 1, name: i === count - 1 ? 'Accounting-report.pdf' : 'file-' + i + '.pdf',
			data: Buffer.concat([invoice, Buffer.from('\n% sample ' + i + '\n')])
		}));
		const received = [];
		const options = openAIPilot({ AS_DFC_OPENAI_API_KEY: 'test' }, async (url, init) => {
			const request = JSON.parse(init.body);
			received.push(Buffer.from(request.input[0].content[1].file_data.split(',')[1], 'base64'));
			return Response.json(answer({ documents: [invoiceDoc], issues: [] }));
		});
		const result = await classifyPackage(attachments, options.classification);
		assert.deepEqual(received, attachments.map(a => a.data));
		assert.equal(result.units, count * 2);
	}
});

test('смешанный комплект через серверный транспорт: PDF, DOCX, XLSX, TXT и восстановление отчёта', async () => {
	const book = new ExcelJS.Workbook();
	book.addWorksheet('PL').getCell('A1').value = 'A'.repeat(1126);
	const docx = new yazl.ZipFile();
	docx.addBuffer(Buffer.from('<Types/>'), '[Content_Types].xml');
	docx.addBuffer(Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Faktura EUR</w:t></w:r></w:p></w:body></w:document>'), 'word/document.xml');
	docx.end();
	const files = [
		{ id: 1, name: '1.pdf', data: invoice },
		{ id: 2, name: '2.docx', data: await buffer(docx.outputStream) },
		{ id: 3, name: '3.xlsx', data: Buffer.from(await book.xlsx.writeBuffer()) },
		{ id: 4, name: '4.txt', data: Buffer.from('Umowa. Wyciąg.') }
	];
	const seen = [];
	const docs = [
		[invoiceDoc], [{ kind: 'invoice', currency: 'EUR', pages: pages('pl') }],
		[{ kind: 'statement', currency: null, pages: pages('pl','pl') }],
		['statement','contract'].map(kind => ({ kind, currency: null, pages: pages('pl') }))
	];
	const options = openAIPilot({ AS_DFC_OPENAI_API_KEY: 'synthetic' }, async (_, init) => {
		const r = JSON.parse(init.body);
		seen.push(r.input[0].content);
		assert.equal(r.store, false);
		return Response.json(answer({ documents: docs[seen.length - 1], issues: [] }));
	});
	const result = await classifyPackage(files, options.classification);
	assert.equal(seen.length, 4);
	assert.equal(seen[0][1].type, 'input_file');
	assert.ok(seen.slice(1).every(parts => parts.every(p => p.type === 'input_text')));
	assert.match(seen[1][1].text, /Faktura EUR/);
	assert.deepEqual(result.files.map(f => f.units), [2,2,2,2]);
	assert.equal(result.files[2].originalPages, null);
	assert.equal(result.files[2].characters, 1126);
	const reports = await createReports(result, new Date(2026, 0, 1));
	const reportBook = new ExcelJS.Workbook();
	await reportBook.xlsx.load(reports.xlsx);
	const registry = reportBook.getWorksheet('Pliki - Files');
	assert.equal(reportBook.getWorksheet('Podsumowanie - Summary').getCell('B5').result, 8);
	assert.equal(registry.getCell('C4').value, null);
	assert.equal(registry.getCell('E4').value, 1126);
	assert.equal(registry.getCell('F4').value, 2);
	const inventory = result.files.map(({ path, position, sourceId, size, sha256 }) =>
		({ path, position, sourceId, size, sha256 }));
	const restored = await readReportCalculation(reports.xlsx, inventory);
	assert.equal(restored.units, 8);
	assert.deepEqual(await createReports(restored, new Date(2026, 0, 1)), reports);
});

test('одинаковые входные тексты учитываются дважды, неизвестный формат блокирует итог', async () => {
	const file = { id: 1, name: 'a.txt', data: Buffer.from('Faktura EUR') };
	let calls = 0;
	const options = { model: 'test', createResponse: async () => {
		calls++;
		return answer({ documents: [{ kind: 'invoice', currency: 'EUR', pages: pages('pl') }], issues: [] });
	} };
	const result = await classifyPackage([file, { ...file, id: 2 }], options);
	assert.equal(calls, 2);
	assert.equal(result.units, 4);
	const incomplete = await classifyPackage([file, { ...file, name: 'a.unknown' }], options);
	assert.equal(calls, 3);
	assert.equal(incomplete.units, null);
	assert.match(incomplete.files[1].issues[0], /unknown/);
});

test('Excel сохраняет строки между страницами, скрытые значения и разметка не входят в расчёт', async () => {
	const book = new ExcelJS.Workbook();
	const sheet = book.addWorksheet('Saldo');
	sheet.getCell('A1').value = 'a'.repeat(1124);
	sheet.getCell('B1').value = 'hidden';
	sheet.getColumn(2).hidden = true;
	sheet.getCell('C1').value = '😀0';
	sheet.addRow(['hidden']).hidden = true;
	book.addWorksheet('hidden', {state:'hidden'}).getCell('A1').value = 'secret';
	book.addWorksheet('Operacje').getCell('B5').value = 'FV 123';
	const files = [{ id: 1, name: 'test.xlsx', data: await book.xlsx.writeBuffer() }];
	const options = { model:'mock', stopOnReview:true, createResponse:async request => {
		const [lead, payload] = request.input[0].content;
		assert.match(lead.text, /Число расчётных страниц: 2/);
		assert.match(request.instructions, /statement всегда возвращай currency=null/);
		assert.deepEqual(JSON.parse(payload.text), [
			{ name:'Saldo', rows:[{ row:1, from:1, to:2, cells:{ A1:'a'.repeat(1124), C1:'😀0' } }] },
			{ name:'Operacje', rows:[{ row:5, from:2, to:2, cells:{ B5:'FV 123' } }] }
		]);
		return answer({ documents:[{ kind:'statement', currency:null, pages:pages('pl','pl') }], issues:[] });
	} };
	const result = await classifyPackage(files, options);
	assert.equal(result.files[0].characters, 1132);
	assert.equal(result.units, 2);
	for (const [currency, error] of [['PLN', /Проверить валюту/], [null, /пропущены страницы/]]) {
		await assert.rejects(classifyPackage(files, { ...options, createResponse:async () =>
			answer({ documents:[{ kind:'statement', currency, pages:pages('pl') }], issues:[] }) }), error);
	}
});
