import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile as readLocalFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { buildZipParts } from './zip-parts.js';
import { createFileUploader, documentField, sourceField, documentName } from './upload.js';

const zipField = 'ufCrm233_1796953933415';
const input = await readLocalFile(new URL('./fixtures/documents.zip', import.meta.url));

function portal() {
	const files = new Map([[1, { name: 'Документы.zip', data: input }], [2, { name: 'ручной.txt', data: Buffer.from('keep') }]]);
	const card = { id: 7, stageId: 'DT1134_395:NEW', categoryId: 395, ufCrm233ShiftIntakeState: 10323,
		[sourceField]: [{ id: 1 }], [zipField]: [], [documentField]: [{ id: 2 }] };
	const writes = [];
	const api = {
		card, files, writes,
		async DoRequest(method, payload) {
			assert.equal(payload.entityTypeId, 1134);
			if (method === 'crm.item.list') return { result: { items: [structuredClone(card)] } };
			assert.equal(payload.id, 7);
			if (api.offline) throw new Error('offline');
			if (method === 'crm.item.get') return { result: { item: structuredClone(card) } };
			assert.equal(method, 'crm.item.update');
			const [field] = Object.keys(payload.fields);
			assert.deepEqual(Object.keys(payload.fields), [field]);
			assert.ok([zipField, documentField].includes(field));
			const values = payload.fields[field];
			assert.deepEqual(values.slice(0, -1), card[field]);
			if (api.before) api.before(field);
			const [name, encoded] = values.at(-1);
			const id = files.size + 1;
			files.set(id, { name, data: Buffer.from(encoded, 'base64') });
			card[field].push({ id });
			writes.push({ field, name, id });
			if (api.after) api.after(field);
			return { result: { item: structuredClone(card) } };
		},
		async readFile({ id }) { return files.get(id); }
	};
	return api;
}
function uploader(api) {
	return createFileUploader({ client: api, readFile: api.readFile, zipField, partLimit: 1000, reconcileDelayMs: 0 });
}
for (const field of [zipField, documentField]) {
	for (const when of ['before', 'after']) {
		test('новый обработчик продолжает без дублей: ' + field + ' / ' + when, async () => {
			const api = portal();
			let attempts = 0;
			api[when] = current => {
				if (current === field && ++attempts === 2) { api.offline = true; throw new Error('connection lost'); }
			};
			await assert.rejects(uploader(api)(7));
			api[when] = undefined;
			api.offline = false;
			const result = await uploader(api)(7);
			const order = api.writes.map(w => w.field);
			assert.ok(result.parts.length > 1);
			assert.deepEqual(order, [...result.parts.map(() => zipField), ...Array(4).fill(documentField)]);
			assert.equal(new Set(api.writes.map(w => w.name)).size, order.length);
			const { inventory, parts } = await buildZipParts([{ id: 1, name: 'Документы.zip', data: input }], 1000);
			for (const [i, part] of result.parts.entries()) {
				assert.deepEqual(api.files.get(part.fileId).data, parts[i].data);
			}
			const docs = api.writes.filter(w => w.field === documentField);
			for (const [i, doc] of docs.entries()) {
				assert.equal(doc.name, documentName(inventory[i]));
				assert.equal(createHash('sha256').update(api.files.get(doc.id).data).digest('hex'), inventory[i].sha256);
			}
			await uploader(api)(7);
			assert.equal(api.writes.length, order.length);
		});
	}
}

test('потерян только ответ: прочитать подтверждение и продолжить; параллельный вызов объединяется', async () => {
	const api = portal();
	api.after = () => { throw new Error('lost response'); };
	const run = uploader(api);
	const [a, b] = await Promise.all([run(7), run(7)]);
	assert.deepEqual(a, b);
	assert.equal(api.writes.length, a.parts.length + a.inventory.length);
});

test('ожидание SHIFT, смена файла и конфликт байтов останавливают запись', async () => {
	const api = portal();
	api.card.ufCrm233ShiftIntakeState = 10319;
	await assert.rejects(uploader(api)(7));
	assert.equal(api.writes.length, 0);
	api.card.ufCrm233ShiftIntakeState = 10323;
	api.after = () => { api.card[sourceField][0].id = 99; };
	await assert.rejects(uploader(api)(7));
	assert.equal(api.writes.length, 1);
	api.after = undefined;
	api.card[sourceField][0].id = 1;
	api.files.get(api.writes[0].id).data = Buffer.from('changed');
	await assert.rejects(uploader(api)(7), /конфликт/i);
	assert.equal(api.writes.length, 1);
});

test('имя для CRM сохраняет номер и расширение в пределах 240 байт', () => {
	const name = documentName({ path: '0001/архив.zip/Папка/' + 'я'.repeat(180) + '#.pdf', position: 100 });
	assert.ok(Buffer.byteLength(name) <= 240);
	assert.ok(name.endsWith(' [100].pdf'));
	assert.equal(documentName({ path: '0001/архив.zip/имя#', position: 1 }), 'архив.zip — имя_ [1]');
});

test('чужое вложение во время операции останавливает загрузку', async () => {
	const api = portal();
	api.after = () => api.card[documentField].push({ id: 500 });
	await assert.rejects(uploader(api)(7), /Состав поля изменился/);
	assert.equal(api.writes.length, 1);
});

test('цикл AS:DFC от раннего вебхука до восстановления загрузки следующим опросом', async t => {
	const { createProcessingQueue } = await import('./processing-queue.js');
	const { webhookServer } = await import('./webhook.js');
	const { once } = await import('node:events');
	const api = portal();
	const downloads = [];
	const client = { async DoRequest(method, payload) {
		const response = await api.DoRequest(method, payload);
		const item = response.result.item;
		if (item) for (const field of [sourceField, documentField, zipField]) {
			for (const file of item[field]) file.urlMachine = '/download/' + file.id;
		}
		return response;
	} };
	const errors = [];
	const queue = createProcessingQueue({ client, ids: [7], write: true, portalUrl: 'https://test.invalid',
		partLimit: 1000, reconcileDelayMs: 0, onError: step => errors.push(step),
		fetchClient: async (url, opts) => {
			assert.equal(url.origin, 'https://test.invalid');
			assert.equal(opts.redirect, 'error');
			const id = Number(url.pathname.split('/').pop());
			downloads.push(id);
			const { name, data } = api.files.get(id);
			return new Response(data, { headers: { 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(name) } });
		} });
	const server = webhookServer({ queue, secret: 'test-secret' });
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => new Promise(resolve => server.close(resolve)));
	api.card.ufCrm233ShiftIntakeState = 10319;
	const response = await fetch('http://127.0.0.1:' + server.address().port + '/webhooks/as-dfc?id=7',
		{ method: 'POST', headers: { Authorization: 'Bearer test-secret' } });
	assert.equal(response.status, 202);
	await queue.whenIdle();
	assert.deepEqual(downloads, []);
	assert.deepEqual(api.writes, []);
	api.card.ufCrm233ShiftIntakeState = 10323;
	api.after = field => {
		if (field === documentField) { api.offline = true; throw new Error('lost response'); }
	};
	await queue.poll();
	await queue.whenIdle();
	assert.equal(errors.length, 1);
	api.offline = false;
	api.after = undefined;
	await queue.poll();
	await queue.whenIdle();
	const { parts, inventory } = await buildZipParts([{ id: 1, name: 'Документы.zip', data: input }], 1000);
	assert.ok(parts.length > 1);
	assert.deepEqual(api.writes.map(w => w.field), [...parts.map(() => zipField), ...inventory.map(() => documentField)]);
	assert.deepEqual(api.writes.slice(parts.length).map(w => w.name), inventory.map(documentName));
	for (const [i, w] of api.writes.entries()) {
		const bytes = api.files.get(w.id).data;
		if (i < parts.length) assert.deepEqual(bytes, parts[i].data);
		else assert.equal(createHash('sha256').update(bytes).digest('hex'), inventory[i - parts.length].sha256);
	}
	assert.equal(api.card.stageId, 'DT1134_395:NEW');
});

test('режим по умолчанию ограничивается проверкой готовности', async () => {
	const { createProcessingQueue } = await import('./processing-queue.js');
	const api = portal();
	const queue = createProcessingQueue({ client: api, ids: [7] });
	await queue.poll();
	await queue.whenIdle();
	assert.deepEqual(api.writes, []);
});

test('ссылка на чужой портал отклоняется до отправки запроса', async () => {
	const { portalFileReader } = await import('./processing-queue.js');
	let calls = 0;
	const read = portalFileReader('https://test.invalid', () => { calls++; });
	await assert.rejects(read({ urlMachine: 'https://other.invalid/file' }), /адрес/);
	assert.equal(calls, 0);
});

test('изменение только полей SHIFT не мешает загрузке и не дублирует ZIP', async () => {
	const api = portal();
	api.after = () => {
		api.card.ufCrm233ShiftSubmissionId = 'late';
		api.card.ufCrm233ShiftReportVersion = 2;
	};
	const first = await uploader(api)(7);
	const writes = api.writes.length;
	delete api.card.ufCrm233ShiftSubmissionId;
	api.card.ufCrm233ShiftReportVersion++;
	assert.deepEqual(await uploader(api)(7), first);
	assert.equal(api.writes.length, writes);
});

test('один выходной ZIP требует только одного чтения исходника', async () => {
	const api = portal();
	let reads = 0;
	const run = createFileUploader({ client:api, zipField, readFile(file) {
		if (file.id === 1) reads++;
		return api.readFile(file);
	} });
	const result = await run(7);
	assert.equal(result.parts.length, 1);
	assert.equal(reads, 1);
});

test('замена исходника между описью и сборкой блокирует публикацию', async () => {
	const api = portal();
	let reads = 0;
	const run = createFileUploader({ client:api, zipField, partLimit:1000, readFile(file) {
		if (file.id === 1 && ++reads === 2) return { name:'other.txt', data:Buffer.from('changed') };
		return api.readFile(file);
	} });
	await assert.rejects(run(7), /Повторная опись/);
	assert.equal(api.writes.length, 0);
});
