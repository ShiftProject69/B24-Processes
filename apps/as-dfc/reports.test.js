import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { classifyPackage } from './classify.js';
import { invoice, mixed, invoiceDoc, mixedDocs, answer } from './fixtures/classification.js';
import { createReports } from './reports.js';

test('оба рапорта строятся из одного расчёта двух PDF', async () => {
	const files = [{ id: 1, name: 'invoice-eur.pdf', data: invoice }, { id: 2, name: 'mixed-documents.pdf', data: mixed }];
	const replies = [[invoiceDoc], mixedDocs];
	const result = await classifyPackage(files, { model: 'test', createResponse: async () => answer({ documents: replies.shift(), issues: [] }) });
	const { pdf, xlsx } = await createReports(result);
	assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
	const workbook = new ExcelJS.Workbook();
	await workbook.xlsx.load(xlsx);
	assert.deepEqual(workbook.worksheets.map(s => s.name), ['Podsumowanie - Summary', 'Pliki - Files', 'Obliczenia - Calculation']);
	assert.equal(workbook.getWorksheet('Podsumowanie - Summary').getCell('B5').result, 9);
	const registry = workbook.getWorksheet('Pliki - Files');
	assert.deepEqual([2, 3].map(n => [registry.getCell('C'+n).value, registry.getCell('D'+n).result]), [[3, 2], [4, 7]]);
	await assert.rejects(createReports({ ...result, units: null }));
	await assert.rejects(createReports({ ...result, units: 10 }));
});

test('500 знаков договора и 500 знаков выписки на двух листах: одна страница по высшей ставке', async () => {
	const source = new ExcelJS.Workbook();
	const contract = 'Umowa stron. '.repeat(40).slice(0, 500);
	const statement = 'Wyciąg bankowy. '.repeat(40).slice(0, 500);
	source.addWorksheet('Umowa').getCell('A1').value = contract;
	source.addWorksheet('Wyciąg').getCell('A1').value = statement;
	const file = { id:1, name:'pakiet.xlsx', data:await source.xlsx.writeBuffer() };
	for (const kinds of [['statement', 'contract'], ['contract', 'statement']]) {
		const result = await classifyPackage([file], { model:'test', createResponse:async request => {
			assert.deepEqual(JSON.parse(request.input[0].content[1].text), [
				{ name:'Umowa', rows:[{ row:1, from:1, to:1, cells:{ A1:contract } }] },
				{ name:'Wyciąg', rows:[{ row:1, from:1, to:1, cells:{ A1:statement } }] }
			]);
			return answer({ documents:kinds.map(kind => ({ kind, currency:null, pages:[{number:1, language:'pl'}] })), issues:[] });
		}});
		assert.equal(result.units, 2);
		const { pdf, xlsx } = await createReports(result);
		assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
		const book = new ExcelJS.Workbook();
		await book.xlsx.load(xlsx);
		assert.equal(book.worksheets[0].getCell('B5').result, 2);
		const registry = book.getWorksheet('Pliki - Files');
		assert.equal(registry.getCell('E2').value, 1000);
		assert.equal(registry.getCell('F2').value, 1);
		const detail = book.getWorksheet('Obliczenia - Calculation');
		for (const [i,kind] of kinds.entries()) {
			const row = detail.getRow(i + 2);
			assert.equal(row.getCell(4).value, '1');
			assert.equal(row.getCell(6).value, kind === 'contract' ? 1 : 0);
			assert.equal(row.getCell(7).value, kind === 'contract' ? 2 : 1);
		}
	}
});
