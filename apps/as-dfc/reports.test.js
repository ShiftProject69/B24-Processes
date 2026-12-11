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
