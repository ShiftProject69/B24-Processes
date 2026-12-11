import test from 'node:test';
import assert from 'node:assert/strict';
import { buffer } from 'node:stream/consumers';
import yazl from 'yazl';
import ExcelJS from 'exceljs';
import { prepareDocument } from './prepare.js';
import { invoice } from './fixtures/classification.js';

test('PDF сохраняет исходные страницы, текст — знаки с пробелами и однократное округление', async () => {
	const pdf = await prepareDocument('счёт.pdf', invoice);
	assert.equal(pdf.originalPages, 3);
	assert.equal(pdf.data, invoice);
	for (const [size, pages] of [[1125, 1], [1126, 2]]) {
		const text = 'a'.repeat(size - 2) + ' 🧾';
		const result = await prepareDocument('документ.txt', Buffer.from(text));
		assert.equal(result.text, text);
		assert.equal(result.originalPages, null);
		assert.equal(result.characters, size);
		assert.equal(result.calculatedPages, pages);
	}
});

test('Excel суммирует содержимое ячеек всех видимых листов и округляет один раз', async () => {
	const book = new ExcelJS.Workbook();
	const first = book.addWorksheet('A');
	first.getCell('A1').value = 'a'.repeat(500);
	first.getCell('A2').value = { formula: '1+1', result: 2 };
	const last = book.addWorksheet('B');
	last.getCell('B4').value = 'b'.repeat(500);
	const result = await prepareDocument('книга.xlsx', Buffer.from(await book.xlsx.writeBuffer()));
	assert.equal(result.characters, 1001);
	assert.equal(result.calculatedPages, 1);
	assert.equal(result.originalPages, null);
	assert.match(result.text, /a\n2\nb/);
});

test('DOCX сохраняет пробел на стыке форматированных фрагментов и текст таблицы', async () => {
	const zip = new yazl.ZipFile();
	zip.addBuffer(Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Umowa </w:t></w:r><w:r><w:t>nr 1</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>PLN</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>'), 'word/document.xml');
	zip.end();
	const result = await prepareDocument('umowa.docx', await buffer(zip.outputStream));
	assert.equal(result.text, 'Umowa nr 1\nPLN');
	assert.equal(result.characters, 13);
});

test('Excel пропускает формулу без результата и сохраняет отображаемый ноль', async () => {
	const book = new ExcelJS.Workbook();
	const sheet = book.addWorksheet('Расчёт');
	sheet.getCell('A1').value = { formula: '1+1' };
	sheet.getCell('A2').value = { formula: '1-1', result: 0 };
	sheet.getCell('A3').value = 'PLN';
	const result = await prepareDocument('расчёт.xlsx', Buffer.from(await book.xlsx.writeBuffer()));
	assert.equal(result.text, '0\nPLN');
	assert.equal(result.characters, 4);
	assert.equal(result.calculatedPages, 1);
});
