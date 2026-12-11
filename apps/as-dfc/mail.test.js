import test from 'node:test';
import assert from 'node:assert/strict';
import { burn } from '@kenjiuno/msgreader/lib/Burner.js';
import ExcelJS from 'exceljs';
import { buildInventory } from './inventory.js';
import { classifyPackage } from './classify.js';
import { createReports } from './reports.js';
import { invoice, invoiceDoc, pages, answer } from './fixtures/classification.js';

const body = 'To jest opis. '.repeat(36).slice(0, 499) + '.';
function eml() {
	return Buffer.from(['From: test@example.invalid','MIME-Version: 1.0','Content-Type: multipart/mixed; boundary=x','',
		'--x','Content-Type: text/plain; charset=utf-8','',body,'--x','Content-Type: application/pdf',
		'Content-Disposition: attachment; filename="faktura.pdf"','Content-Transfer-Encoding: base64','',
		invoice.toString('base64'),'--x--',''].join('\r\n'));
}
function msg() {
	function stream(name, data) {
		return { name:'__substg1.0_' + name, type:2, length:data.length, binaryProvider:() => Uint8Array.from(data) };
	}
	return Buffer.from(burn([
		{ name:'Root Entry', type:5, length:0, children:[1,2] },
		stream('1000001F', Buffer.from(body, 'utf16le')),
		{ name:'__attach_version1.0_#00000000', type:1, length:0, children:[3,4] },
		stream('3707001F', Buffer.from('faktura.pdf','utf16le')), stream('37010102', invoice)
	]));
}
for (const [ext, make] of [['eml', eml], ['msg', msg]]) {
	test(ext + ' body and invoice each reach tariff and report', async () => {
		const letter = { id:1, name:'test.' + ext, data:make() };
		const inventory = await buildInventory([letter]);
		assert.equal(inventory.length, 2);
		assert.equal(inventory[0].size, 500);
		assert.equal(inventory[1].size, invoice.length);
		assert.match(inventory[1].path,/faktura.pdf$/);
		const result = await classifyPackage([letter], { model:'mock', createResponse: async request => {
			const text = request.input[0].content[1].type === 'input_text';
			if (text) assert.match(request.instructions, /текст письма/i);
			return answer({documents:[text ? { kind:'other', currency:null, pages:pages('pl') } : invoiceDoc], issues:[]});
		}});
		assert.deepEqual(result.files.map(f => f.units),[2,2]);
		const reports = await createReports(result,new Date('2026-12-11T12:00:00Z'));
		const workbook = new ExcelJS.Workbook();
		await workbook.xlsx.load(reports.xlsx);
		assert.equal(workbook.worksheets[0].getCell('B5').result,4);
		assert.ok(reports.pdf.length);
	});
}

test('nested mail with repeated attachment names retains both original files', async () => {
	const inner = eml();
	const parts = Array.from({length:2}, () => ['--outer','Content-Type: message/rfc822',
		'Content-Disposition: attachment; filename="same.eml"','Content-Transfer-Encoding: base64','',inner.toString('base64')].join('\r\n'));
	const raw = ['MIME-Version: 1.0','Content-Type: multipart/mixed; boundary=outer','',...parts,'--outer--',''].join('\r\n');
	const input = [{ id:42, name:'outer.eml', data:Buffer.from(raw) }];
	const inventory = await buildInventory(input, {onDocument(row, data) {
		assert.equal(row.sourceId, 42);
		if (row.mailBody) assert.equal(data.toString(), body);
		else assert.deepEqual(data, invoice);
	}});
	assert.equal(inventory.length, 4);
	assert.equal(new Set(inventory.map(row => row.path)).size,4);
	await assert.rejects(buildInventory(input, {maxDepth:1}), /глубина/);
});
