import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { webhookServer } from './webhook.js';

test('вебхук принимает авторизованный POST для ID из пилота', async t => {
	const submitted = [];
	const server = webhookServer({ secret: 'test-secret', queue: { enqueue(id) {
		submitted.push(id);
		return id === 1;
	} } });
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => new Promise(resolve => server.close(resolve)));
	const url = 'http://127.0.0.1:' + server.address().port + '/webhooks/as-dfc?id=';
	async function status(id, method = 'POST', authorization = 'Bearer test-secret') {
		return (await fetch(url + id, { method, headers: { authorization } })).status;
	}
	assert.equal(await status('1', 'GET'), 405);
	assert.equal(await status('1', 'POST', 'invalid'), 403);
	assert.equal(await status('0'), 400);
	assert.equal(await status('2'), 404);
	assert.equal(await status('1'), 202);
	for (const method of ['GET', 'POST']) {
		assert.equal((await fetch(url + '1&key=test-secret', { method })).status, 202);
		assert.equal((await fetch(url + '1&key=wrong', { method })).status, 403);
	}
	assert.deepEqual(submitted, [2, 1, 1, 1]);
});

test('вебхук ждёт подтверждения записи, при отказе базы отвечает 503', async t => {
	const { promise, resolve } = Promise.withResolvers();
	const entered = Promise.withResolvers();
	const server = webhookServer({ secret: 'test', queue: { async enqueue(id) {
		if (id === 2) throw new Error('test outage');
		entered.resolve();
		await promise;
		return true;
	} } });
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => new Promise(done => server.close(done)));
	const url = 'http://127.0.0.1:' + server.address().port + '/webhooks/as-dfc?key=test&id=';
	let answered = false;
	const pending = fetch(url + 1).then(response => { answered = true; return response.status; });
	await entered.promise;
	assert.equal((await fetch(url + 2)).status, 503);
	assert.equal(answered, false);
	resolve();
	assert.equal(await pending, 202);
});
