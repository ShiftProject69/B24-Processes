import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFName } from 'pdf-lib';
import { classifyPackage } from './classify.js';
import { invoice, invoiceDoc, pages, answer } from './fixtures/classification.js';
import { pdfByteLimit, pdfRanges } from './pdf-ranges.js';

async function samplePdf(labels, bytesPerPage = 0) {
	const pdf = await PDFDocument.create();
	for (const label of labels) {
		const page = pdf.addPage();
		page.drawText(label);
		if (bytesPerPage) {
			const stream = pdf.context.stream(new Uint8Array(bytesPerPage));
			page.node.set(PDFName.of('TestPayload'), pdf.context.register(stream));
		}
	}
	return Buffer.from(await pdf.save());
}

test('две присланные копии фактуры в EUR оплачиваются по отдельности', async () => {
	const result = await classifyPackage([1,2].map(id => ({id, name:'FV.pdf', data:invoice})), {
		model:'mock', createResponse:async () => answer({documents:[invoiceDoc], issues:[]})
	});
	assert.deepEqual(result.files.map(f => [f.path, f.units]), [['0001/FV.pdf',2], ['0002/FV.pdf',2]]);
	assert.equal(result.units,4);
});

test('полный и частичный переводы: одна ставка на страницу', async () => {
	const data = await samplePdf([
		'Dostawa w terminie 14 dni. / Delivery within 14 days.',
		'Umowa / Contract. Delivery within 14 days.',
		'Umowa / Contract. Dostawa w terminie 14 dni.'
	]);
	const result = await classifyPackage([{id:1, name:'translation.pdf', data}], { model:'mock', createResponse:async req => {
		assert.match(req.instructions,/полностью переведён на другой язык, выбери pl один раз/);
		assert.match(req.instructions,/При частичном переводе выбери язык основной части/);
		assert.match(req.instructions,/условиях только на английском выбери other, при условиях только на польском — pl/);
		return answer({documents:[{kind:'contract',currency:null,pages:pages('pl','other','pl')}],issues:[]});
	}});
	assert.deepEqual(result.files[0].documents[0].lines.map(line => line.units),[2,4,2]);
	assert.equal(result.units,8);
});

test('PDF свыше 50 МБ: фактура через границу и следующая фактура той же валюты', async () => {
	const data = await samplePdf(['A 1/5','A 2/5','A 3/5','A 4/5','A 5/5','B 1/1'], 10_100_000);
	assert.ok(data.length >= pdfByteLimit);
	const lengths = [];
	const saved = [];
	const progress = {
		async load() { return null; },
		async save(range, rows) {
			saved.push([range.from, range.to, rows.reduce((sum, row) => sum + row.units, 0)]);
		}
	};
	const result = await classifyPackage([{id:1, name:'large.pdf', data}], {model:'mock', progress, createResponse:async req => {
		const bytes = Buffer.from(req.input[0].content[1].file_data.split(',')[1], 'base64');
		assert.ok(bytes.length < pdfByteLimit);
		const pdf = await PDFDocument.load(bytes);
		const n = pdf.getPageCount();
		lengths.push(n);
		const doc = numbers => ({kind:'invoice',currency:'EUR',pages:numbers.map(number => ({number,language:'pl'}))});
		return answer({documents:lengths.length === 1 ? [doc([1,2,3,4])] : [doc([1,2]),doc([3])],issues:[]});
	}});
	assert.deepEqual(lengths,[4,3]);
	assert.deepEqual(saved, [[1,4,2],[4,6,2]]);
	assert.deepEqual(result.files[0].documents.map(doc => doc.pages),[[1,2,3,4,5],[6]]);
	assert.equal(result.units,4);
});

test('непомещающийся диапазон блокирует расчёт', async () => {
	const data = await samplePdf(['A','B'], 1000);
	await assert.rejects(async () => {
		for await (const part of pdfRanges(data,2,1000)) assert.fail('Лишний диапазон ' + part.start);
	}, /не помещаются/);
});
