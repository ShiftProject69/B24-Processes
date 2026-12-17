import test from 'node:test';
import assert from 'node:assert/strict';
import { invoice, mixed, pages, invoiceDoc, mixedDocs, answer } from './fixtures/classification.js';
import { classifyPackage, calculateTariff } from './classify.js';

test('два PDF, отдельный запрос на файл, границы документов и расчёт', async () => {
	const files = [invoice, mixed].map((data, i) => ({ id: i + 1, name: 'client-' + i + '.pdf', data }));
	let calls = 0;
	const result = await classifyPackage(files, { model: 'test-model', createResponse: async request => {
		const part = request.input[0].content.find(p => p.type === 'input_file');
		assert.deepEqual(Buffer.from(part.file_data.split(',')[1], 'base64'), files[calls].data);
		assert.ok(!part.filename.includes('client'));
		assert.equal(request.store, false);
		assert.equal(request.text.format.strict, true);
		return answer({ documents: calls++ === 0 ? [invoiceDoc] : mixedDocs, issues: [] });
	} });
	assert.equal(calls, 2);
	assert.deepEqual(result.files.map(f => [f.originalPages, f.documents.length, f.units]), [[3, 1, 2], [4, 3, 7]]);
	assert.deepEqual(result.files[1].documents.map(d => d.units), [1, 4, 2]);
	assert.equal(result.originalPages, 7);
	assert.equal(result.units, 9);
});

test('восемь тарифов, включая страницы разных языков одного документа', () => {
	for (const [kind, expected] of [['contract', [2, 4]], ['statement', [1, 2]], ['other', [2, 4]]]) {
		const [doc] = calculateTariff([{ kind, currency: null, pages: pages('pl', 'other') }], 2);
		assert.deepEqual(doc.lines.map(line => line.units), expected);
	}
	for (const kind of ['invoice', 'bill', 'pro_forma']) {
		for (const [currency, expected] of [['PLN', 1], ['USD', 2]]) {
			assert.equal(calculateTariff([{ ...invoiceDoc, kind, currency }], 3)[0].units, expected);
		}
	}
});

test('пропуск, повтор, выход за границы и неизвестное основание блокируют итог', () => {
	for (const numbers of [[1, 3], [1, 1, 3], [1, 2, 4]]) {
		assert.throws(() => calculateTariff([{ ...invoiceDoc, pages: numbers.map(number => ({ number, language: 'pl' })) }], 3));
	}
	assert.throws(() => calculateTariff([{ ...invoiceDoc, currency: null }], 3));
	assert.throws(() => calculateTariff([{ kind: 'other', currency: null, pages: pages('unknown') }], 1));
});

test('при нечитаемой странице весь комплект требует разбора', async () => {
	const result = await classifyPackage([{ id: 1, name: 'scan.pdf', data: invoice }], {
		model: 'test', createResponse: async () => answer({ documents: [], issues: ['Нечитаемая страница 2'] })
	});
	assert.equal(result.units, null);
	assert.equal(result.files[0].originalPages, 3);
	assert.match(result.files[0].issues[0], /2/);
});

test('PDF: выписка и транспортный документ сохраняют проверки валюты и замечаний', async () => {
	const run = (kind, currency, issues = []) => classifyPackage([{ id:1, name:'test.pdf', data:invoice }], {
		model:'test', stopOnReview:true, createResponse:async request => {
			assert.match(request.instructions, /statement всегда возвращай currency=null/);
			assert.match(request.instructions, /Bill of Lading/);
			assert.match(request.instructions, /отсутствие специальной категории не является причиной для issues/);
			return answer({ documents:[{ kind, currency, pages:pages('other','other','other') }], issues });
		}
	});
	assert.equal((await run('statement', null)).units, 6);
	assert.equal((await run('other', null)).units, 12);
	await assert.rejects(run('statement', 'USD'), /Проверить валюту/);
	await assert.rejects(run('other', null, ['Не читается страница']), /ручной проверки/);
});
