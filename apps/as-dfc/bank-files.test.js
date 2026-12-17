import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { prepareDocument } from './prepare.js';
import { classifyPackage } from './classify.js';
import { openAIPilot } from './openai-pilot.js';
import { createReports, readReportCalculation } from './reports.js';
import { pages, answer } from './fixtures/classification.js';

test('CSV/TSV: delimiters, quoting, whitespace and line breaks inside a cell', async () => {
	for (const [ext, body] of [
		['csv', 'sep=;\r\n"Opis; ruchu";" 2,00 "\r\n"A ""B""";"C\nD"'],
		['csv', '"Opis; ruchu"," 2,00 "\r\n"A ""B""","C\nD"'],
		['tsv', 'Opis; ruchu\t 2,00 \n"A ""B"""\t"C\nD"']
	]) {
		const r = await prepareDocument('test.' + ext, Buffer.from(body));
		const values = ['Opis; ruchu', ' 2,00 ', 'A "B"', 'C\nD'];
		assert.equal(r.text, values.join('\n'));
		assert.equal(r.characters, values.join('').length);
	}
	const excel = Buffer.concat([Buffer.from([255,254]), Buffer.from('a;b\r\n1;2', 'utf16le')]);
	assert.equal((await prepareDocument('PL.csv', excel)).characters, 4);
	await assert.rejects(prepareDocument('bad.csv', Buffer.from('"unterminated')));
});

test('XML: element content alone sets page boundaries, currency and structure reach classifier', async () => {
	const memo = 'A'.repeat(1124);
	for (const xml of [
		'<Document><BkToCstmrStmt><Stmt><Memo>'+memo+'</Memo><Amt Ccy="EUR">10</Amt></Stmt></BkToCstmrStmt></Document>',
		'<s:Document xmlns:s="urn:example">\n <s:BkToCstmrStmt>\n  <s:Stmt><s:Memo><![CDATA['+memo+']]></s:Memo>\n <s:Amt Ccy="EUR">10</s:Amt></s:Stmt></s:BkToCstmrStmt></s:Document>'
	]) {
		const r = await prepareDocument('statement.xml', Buffer.from(xml));
		assert.equal(r.characters, 1126);
		assert.equal(r.calculatedPages, 2);
		assert.match(r.textPages.join(' '), /BkToCstmrStmt/);
		assert.match(r.textPages.join(' '), /EUR/);
	}
	await assert.rejects(prepareDocument('bad.xml', Buffer.from('<Document>')));
	await assert.rejects(prepareDocument('bad.xml', Buffer.from('<!DOCTYPE doc><doc>data</doc>')));
});

test('synthetic CSV, TSV, MT940, CAMT.053 and invoice XML through transport and reports', async () => {
	const samples = [
		['csv','Opis;Kwota\nWpłata;10,50','statement',1],
		['tsv','Opis\tKwota\nWpłata\t10','statement',1],
		['sta',':20:TEST\r\n:25:PL00\r\n:61:TEST\r\n:86:Opłata','statement',1],
		['xml','<Document><BkToCstmrStmt><Stmt><Ustrd>'+ 'x'.repeat(1126)+'</Ustrd></Stmt></BkToCstmrStmt></Document>','statement',2],
		['xml','<Invoice><DocumentCurrencyCode>EUR</DocumentCurrencyCode><VAT currencyID="PLN">23</VAT></Invoice>','invoice',1]
	];
	const files = samples.map(([ext, text], i) => ({ id:i+1, name:i+'.'+ext, data:Buffer.from(text) }));
	let calls = 0;
	const opts = openAIPilot({ AS_DFC_OPENAI_API_KEY:'test' }, async (_, init) => {
		const request = JSON.parse(init.body);
		const material = JSON.parse(request.input[0].content[1].text);
		const [, , kind, expectedPages] = samples[calls++];
		assert.equal(material.length, expectedPages);
		if (kind === 'invoice') assert.match(material.join(' '), /DocumentCurrencyCode/);
		return Response.json(answer({ documents:[{ kind, currency:kind === 'invoice' ? 'EUR' : null,
			pages:pages(...material.map(() => 'pl')) }], issues:[] }));
	});
	const result = await classifyPackage(files, opts.classification);
	assert.equal(calls, 5);
	assert.deepEqual(result.files.map(f => f.units), [1,1,1,2,2]);
	assert.equal(result.units, 7);
	const date = new Date('2026-12-11T12:00:00Z');
	const reports = await createReports(result, date);
	const book = new ExcelJS.Workbook();
	await book.xlsx.load(reports.xlsx);
	assert.equal(book.worksheets[0].getCell('B5').result, 7);
	const restored = await readReportCalculation(reports.xlsx, result.files.map(({path, position, sourceId, size, sha256}) => ({path, position, sourceId, size, sha256})));
	assert.deepEqual(await createReports(restored, date), reports);
});

test('MT940: CP852 только при ошибке UTF-8 и наличии банковских полей', async () => {
	const prefix = ':20:TEST\r\n:61:261217D1,00NTRF\r\n:86:';
	const cp852 = Buffer.from(prefix + 'Op\x88ata za przelew', 'latin1');
	const expected = prefix + 'Opłata za przelew';
	for (const ext of ['txt', 'mt940', 'sta', '940']) {
		const result = await prepareDocument('bank.' + ext, cp852);
		assert.equal(result.text, expected);
		assert.equal(result.characters, expected.length);
	}
	for (const data of [Buffer.from(expected), Buffer.from('\ufeff' + expected, 'utf16le')]) {
		assert.equal((await prepareDocument('bank.txt', data)).text, expected);
	}
	for (const bad of [Buffer.from([0x88]), Buffer.concat([cp852, Buffer.of(0)]),
		Buffer.concat([Buffer.from('\ufeff'), cp852]), Buffer.from(':20:x\n:61:\x88', 'latin1')]) {
		await assert.rejects(prepareDocument('bad.txt', bad), {code:'ERR_ENCODING_INVALID_ENCODED_DATA'});
	}
});
