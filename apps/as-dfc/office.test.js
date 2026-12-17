import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { buffer } from 'node:stream/consumers';
import yazl from 'yazl';
import * as XLS from '@e965/xlsx';
import { prepareDocument } from './prepare.js';
import { classifyPackage } from './classify.js';
import { buildInventory } from './inventory.js';
import { createReports, readReportCalculation } from './reports.js';
import { answer, pages } from './fixtures/classification.js';

const doc = await readFile(new URL('./fixtures/contract.doc', import.meta.url));
const rtf = Buffer.from(String.raw`{\rtf1\ansi\ansicpg1250{\fonttbl{\f0 Arial;}}{\info{\title Secret}}{\b Cena} \'b3\u322?{\pict 1234}\par PLN}`);
async function zip(entries) {
	const file = new yazl.ZipFile();
	for (const [name, data] of Object.entries(entries)) file.addBuffer(Buffer.from(data), name);
	file.end();
	return buffer(file.outputStream);
}
function odf(type, content) {
	return zip({ mimetype: 'application/vnd.oasis.opendocument.' + type, 'META-INF/manifest.xml': '<manifest/>',
		'content.xml': `<o:document-content xmlns:o="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
			xmlns:t="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
			xmlns:a="urn:oasis:names:tc:opendocument:xmlns:table:1.0">
			<o:body><o:${type}>${content}</o:${type}></o:body></o:document-content>` });
}
const odt = await odf('text', '<t:h>Umowa</t:h><t:p>Nr<t:s t:c="2"/><t:span>123</t:span><o:annotation><t:p>secret</t:p></o:annotation></t:p>');
const ods = await odf('spreadsheet', `<a:table><a:table-column a:visibility="collapse"/>
	<a:table-row a:number-rows-repeated="2"><a:table-cell><t:p>secret</t:p></a:table-cell>
	<a:table-cell a:number-columns-repeated="2"><t:p>PLN</t:p></a:table-cell>
	<a:table-cell a:formula="of:=1-1" o:value="0"/><a:table-cell a:formula="of:=1+1"/></a:table-row>
	<a:table-row a:visibility="collapse"><a:table-cell><t:p>skip</t:p></a:table-cell></a:table-row></a:table>
	<a:table><a:table-row><a:table-cell o:value="12.5"><t:p>12,50</t:p></a:table-cell></a:table-row></a:table>`);
function xls() {
	const book = XLS.utils.book_new();
	for (const [name, value] of [['A','abc'], ['B',0], ['C','secret']]) {
		XLS.utils.book_append_sheet(book, XLS.utils.aoa_to_sheet([[value]]), name);
	}
	XLS.utils.book_set_sheet_visibility(book, 2, 1);
	return XLS.write(book, { type: 'buffer', bookType: 'xls' });
}
const excelSheets = ['A','B'].map((name, i) => ({
	name, rows: [{ row: 1, from: 1, cells: { A1: i ? '0' : 'abc' }, to: 1 }]
}));
const samples = [
	['a.doc', doc, 'Umowa nr 123'], ['b.xls', xls(), 'abc\n0'], ['c.odt', odt, 'Umowa\nNr  123'],
	['d.ods', ods, 'PLN\nPLN\n0\nPLN\nPLN\n0\n12,50'], ['e.rtf', rtf, 'Cena łł\nPLN']
];
for (const [name, data, expected] of samples) {
	test(name + ': only visible values enter the calculation', async () => {
		const result = await prepareDocument(name, data);
		assert.equal(result.text, expected);
		assert.equal(result.characters, expected.replaceAll('\n', '').length);
		if (name.endsWith('.xls')) assert.deepEqual(result.sheets, excelSheets);
		else assert.deepEqual(result.textPages, [expected]);
	});
}

test('office archive keeps five positions, sends text and restores both reports', async () => {
	const data = await zip(Object.fromEntries(samples));
	const input = [{ name: 'office.zip', id: 1, data }];
	const inventory = await buildInventory(input);
	assert.equal(inventory.length, samples.length);
	const sent = [];
	const result = await classifyPackage(input, { model: 'mock', createResponse: async request => {
		const part = request.input[0].content[1];
		assert.equal(part.type, 'input_text');
		sent.push(JSON.parse(part.text));
		return answer({ documents: [{ kind: 'contract', currency: null, pages: pages('pl') }], issues: [] });
	} });
	assert.deepEqual(sent, samples.map(([name,,text]) => name.endsWith('.xls') ? excelSheets : [text]));
	assert.equal(result.units, 10);
	const date = new Date('2026-12-14T12:00:00Z');
	const reports = await createReports(result, date);
	const restored = await readReportCalculation(reports.xlsx, inventory);
	assert.equal(restored.units, 10);
	assert.deepEqual(await createReports(restored, date), reports);
});

test('1125 and 1126 characters across sheets, no markup or synthetic separators', async () => {
	for (const size of [1125,1126]) {
		const source = ['a'.repeat(500), 'b'.repeat(size - 500)].map(s =>
			'<a:table><a:table-row><a:table-cell><t:p>' + s + '</t:p></a:table-cell></a:table-row></a:table>').join('');
		const result = await prepareDocument('x.ods', await odf('spreadsheet', source));
		assert.equal(result.characters, size);
		assert.equal(result.calculatedPages, Math.ceil(size / 1125));
	}
});

test('damaged office input cannot publish a partial calculation', async () => {
	for (const [name] of samples) await assert.rejects(prepareDocument(name, Buffer.from('broken')));
	const result = await classifyPackage([{ id:1, name:'broken.rtf', data:Buffer.from('{\\rtf1 broken') }],
		{ model:'mock', createResponse: () => assert.fail('invalid RTF') });
	assert.equal(result.units, null);
});
