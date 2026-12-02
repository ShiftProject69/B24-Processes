import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createProcessor, fields, stages } from './handler.js';
import { webhookServer } from './server.js';

function fixture({ write = true, lost = false, change } = {}) {
	const item = { stageId: stages.input, [fields.files]: [{ id: 8 }], [fields.received]: '2026-03-15', [fields.sender]: 'Manual' };
	let reads = 0, updates = 0, calls = 0;
	const client = { async DoRequest(method, args) {
		switch (method) {
		case 'crm.item.get':
			if (++reads === 2) change?.(item);
			return { result: { item: structuredClone(item) } };
		case 'lists.element.get':
			return { result: [{ NAME: args.FILTER.NAME, ID: args.IBLOCK_ID === 93 ? '2547' : '2591' }] };
		case 'crm.item.update':
			updates++;
			Object.assign(item, args.fields);
			if (lost) throw new Error('lost response');
			return {};
		default: throw new Error(method);
		}
	} };
	const processItem = createProcessor({ client, write, getTypes: async () => [{ id: '1' }], extract: async () => {
		calls++;
		return { sender: 'Auto', recipient: 'ABC', description: 'Письмо', pages: 2, term: '-', typeId: '1' };
	} });
	return { item, processItem, counts: () => [updates, calls] };
}

test('concurrent webhook, lost response and repeated delivery produce one update', async () => {
	const f = fixture({ lost: true, change: item => { item[fields.recipient] = 'Manual edit'; } });
	const results = await Promise.all([f.processItem('23'), f.processItem('23')]);
	assert.deepEqual(results.map(r => r.status), ['updated', 'updated']);
	assert.equal((await f.processItem('23')).status, 'skipped-stage');
	assert.deepEqual(f.counts(), [1, 1]);
	assert.equal(f.item[fields.sender], 'Manual');
	assert.equal(f.item[fields.recipient], 'Manual edit');
	assert.equal(f.item[fields.month], '2547');
	assert.equal(f.item[fields.year], '2591');
	assert.deepEqual(f.item[fields.typeId], ['1']);
});

test('changed scan or stage prevents update', async () => {
	for (const change of [i => { i[fields.files] = [{ id: 9 }]; }, i => { i.stageId = stages.review; }]) {
		const f = fixture({ change });
		assert.equal((await f.processItem(1)).status, 'changed-during-processing');
		assert.deepEqual(f.counts(), [0, 1]);
	}
});

test('missing scan or date does not call recognition', async () => {
	for (const name of [fields.files, fields.received]) {
		const f = fixture();
		delete f.item[name];
		assert.equal((await f.processItem(1)).status, 'missing-scan-or-date');
		assert.deepEqual(f.counts(), [0, 0]);
	}
});

test('actual webhook URL accepts a Bitrix POST and rejects invalid input', async t => {
	const f = fixture({ write: false });
	const server = webhookServer({ secret: 'example', processItem: f.processItem });
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => new Promise(resolve => server.close(resolve)));
	const url = 'http://127.0.0.1:' + server.address().port + '/hooks/ads-idoc';
	assert.equal((await fetch(url + '?id=23')).status, 403);
	assert.equal((await fetch(url + '?key=example&id=no')).status, 400);
	const response = await fetch(url + '?key=example&id=23', { method: 'POST', body: 'document_id=unused' });
	assert.equal(response.status, 200);
	assert.equal((await response.json()).status, 'preview');
	assert.deepEqual(f.counts(), [0, 1]);
});

test('zero period references are empty, a concurrent manual selection is preserved', async () => {
	for (const manual of [false, true]) {
		const f = fixture({ change: item => { if (manual) item[fields.month] = 2549; } });
		f.item[fields.month] = 0;
		f.item[fields.year] = '0';
		await f.processItem('23');
		assert.equal(f.item[fields.month], manual ? 2549 : '2547');
		assert.equal(f.item[fields.year], '2591');
	}
});

test('authenticated webhook writes a private stage report without payloads or error text', async t => {
	const { mkdtemp, readdir, readFile, rm } = await import('node:fs/promises');
	const { tmpdir } = await import('node:os');
	const { join } = await import('node:path');
	const dir = await mkdtemp(join(tmpdir(), 'idoc-report-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const server = webhookServer({ secret: 'private-key', reportDirectory: dir, processItem: async (id, trace) => {
		await trace('request-model');
		throw Object.assign(new Error('private document content'), { status: 429 });
	} });
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => new Promise(resolve => server.close(resolve)));
	const url = 'http://127.0.0.1:' + server.address().port + '/hooks/ads-idoc?id=1735';
	assert.equal((await fetch(url)).status, 403);
	assert.deepEqual(await readdir(dir), []);
	assert.equal((await fetch(url + '&key=private-key')).status, 502);
	const [file] = await readdir(dir);
	const content = await readFile(join(dir, file), 'utf8');
	assert.doesNotMatch(content, /private-key|private document content|https?:/);
	const events = content.trim().split('\n').map(line => JSON.parse(line));
	assert.deepEqual(events.map(e => e.event), ['received', 'request-model', 'failed']);
	assert.ok(events.every(e => e.cardId === '1735'));
	assert.equal(events.at(-1).upstreamStatus, 429);
});
