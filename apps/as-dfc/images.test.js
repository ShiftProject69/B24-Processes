import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import ExcelJS from 'exceljs';
import { prepareDocument } from './prepare.js';
import { classifyPackage } from './classify.js';
import { createReports, readReportCalculation } from './reports.js';
import { openAIPilot } from './openai-pilot.js';
import { answer, pages } from './fixtures/classification.js';

const fixture = name => readFile(new URL('./fixtures/' + name, import.meta.url));

test('JPEG и трёхстраничный TIFF: порядок страниц, рапорты и восстановление', async () => {
	const files = await Promise.all(['photo-invoice.jpg', 'scan-statement.tiff'].map(async (name, i) =>
		({ id: i + 1, name, data: await fixture(name) })));
	const received = [];
	const options = openAIPilot({ AS_DFC_OPENAI_API_KEY: 'synthetic' }, async (_, init) => {
		const request = JSON.parse(init.body);
		assert.equal(request.store, false);
		const images = request.input[0].content.slice(1);
		const markers = [];
		for (const image of images) {
			assert.equal(image.type, 'input_image');
			assert.match(image.image_url, /^data:image\/(png|jpeg);base64,/);
			const bytes = Buffer.from(image.image_url.split(',')[1], 'base64');
			const { data } = await sharp(bytes).removeAlpha().raw().toBuffer({ resolveWithObject: true });
			markers.push([...data.subarray(0, 3)]);
		}
		received.push(markers);
		const doc = received.length === 1 ? { kind: 'invoice', currency: 'EUR', pages: pages('pl') } :
			{ kind: 'statement', currency: null, pages: pages('pl', 'pl', 'pl') };
		return Response.json(answer({ documents: [doc], issues: [] }));
	});
	const result = await classifyPackage(files, options.classification);
	assert.deepEqual(received.map(rows => rows.length), [1, 3]);
	assert.deepEqual(received[1], [[255,0,0], [0,128,0], [0,0,255]]);
	assert.deepEqual(result.files.map(f => [f.originalPages, f.units]), [[1,2], [3,3]]);
	assert.equal(result.units, 5);
	const date = new Date('2026-12-11T12:00:00Z');
	const reports = await createReports(result, date);
	const book = new ExcelJS.Workbook();
	await book.xlsx.load(reports.xlsx);
	assert.equal(book.worksheets[0].getCell('B5').result, 5);
	const inventory = result.files.map(({ path, position, sourceId, size, sha256 }) => ({ path, position, sourceId, size, sha256 }));
	const restored = await readReportCalculation(reports.xlsx, inventory);
	assert.deepEqual(await createReports(restored, date), reports);
});

test('PNG и HEIC: одно фото, даже при имени без расширения', async () => {
	const png = await sharp(await fixture('photo-invoice.jpg')).png().toBuffer();
	for (const data of [png, await fixture('photo-invoice.heic')]) {
		const prepared = await prepareDocument('upload', data);
		assert.equal(prepared.originalPages, 1);
		assert.equal(prepared.images.length, 1);
	}
});

test('повреждённый TIFF блокирует итог до вызова модели', async () => {
	const data = (await fixture('scan-statement.tiff')).subarray(0, 32);
	const result = await classifyPackage([{ id: 1, name: 'broken.tiff', data }], {
		model: 'test', createResponse: () => assert.fail('unexpected model call')
	});
	assert.equal(result.units, null);
	assert.ok(result.files[0].issues.length);
});

test('части скана перекрываются на одну страницу по объёму и по числу кадров', async () => {
	const { imageRanges } = await import('./images.js');
	const ranges = sizes => Array.from(imageRanges(sizes.map(mib => ({ bytes: { length: mib * 1024 * 1024 } }))),
		({ start, length }) => [start, length]);
	assert.deepEqual(ranges([16, 16, 1, 1]), [[0,2],[1,3]]);
	assert.deepEqual(ranges([40, 40, 40]), [[0,2],[1,2]]);
	assert.deepEqual(ranges(Array(64).fill(0.1)), [[0,32],[31,32],[62,2]]);
});

test('TIFF из 34 страниц после обрыва продолжает одну фактуру без повторного начисления', async () => {
	const data = await sharp(Buffer.alloc(34 * 16 * 16 * 3, 150),
		{ raw: { width:16, height:16 * 34, pageHeight:16, channels:3 } }).tiff().toBuffer();
	const input = [{ id:1, name:'invoice.tiff', data }];
	const saved = new Map(), calls = [];
	const options = { model:'mock', progress:{
		load: ({from}) => saved.get(from),
		save: ({from}, rows) => {
			saved.set(from, [{ kind:'invoice', currency:'EUR',
				pages:rows.map(r => ({ number:r.page - from + 1, language:r.language })) }]);
		}
	}, createResponse(request) {
		const n = request.input[0].content.length - 1;
		calls.push(n);
		if (calls.length === 2) throw new Error('test interruption');
		return answer({ documents:[{ kind:'invoice', currency:'EUR', pages:pages(...Array(n).fill('pl')) }], issues:[] });
	} };
	await assert.rejects(classifyPackage(input, options), /test interruption/);
	const result = await classifyPackage(input, options);
	assert.deepEqual(calls, [32,3,3]);
	assert.equal(result.units, 2);
	assert.deepEqual(result.files[0].documents[0].pages, Array.from({length:34}, (_,i) => i+1));
	saved.get(32)[0].currency = 'PLN';
	assert.equal((await classifyPackage(input, options)).units, null);
});
