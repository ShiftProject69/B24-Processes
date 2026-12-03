import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequestsServer } from './server.js';
import { showFrame, registerTab } from './frame.js';

const portalUrl = 'https://portal.example';
const tab = { pathname: '/requests/tab', origin: 'https://app.example' };

async function start(t, results) {
	const calls = [];
	const server = createRequestsServer({ portalUrl, fetchClient: async (url, options) => {
		const method = new URL(url).pathname.replace('/rest/', '');
		const params = JSON.parse(options.body);
		calls.push({ url, params });
		const data = results[method];
		if (!data) throw new Error('Unexpected REST method');
		return Response.json(data, { status: data.error ? 403 : 200 });
	} });
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => new Promise(resolve => server.close(resolve)));
	return { base: 'http://127.0.0.1:' + server.address().port, calls };
}

function controls() {
	return { status: { hidden: false }, button: { hidden: true, dataset: {} } };
}

test('открытие строки №7 вызывает мессенджер после проверки OAuth и связи с чатом', async t => {
	const { base, calls } = await start(t, {
		profile: { result: { ID: '1' } }, 'im.chat.get': { result: { ID: 13657 } },
		'im.dialog.get': { result: { id: 13657 } }
	});
	const shell = await fetch(base + tab.pathname + '?DOMAIN=portal.example', { method: 'POST' });
	assert.equal(shell.status, 200);
	assert.equal(shell.headers.get('content-security-policy'), 'frame-ancestors ' + portalUrl);
	assert.match(await shell.text(), /src="\/requests\/frame.js"/);
	assert.equal((await fetch(base + '/requests/frame.js')).status, 200);
	assert.equal(calls.length, 0);

	const ui = controls();
	const opened = [];
	const sdk = { getAuth: () => ({ access_token: 'test-user-token' }), im: { openMessenger: id => opened.push(id) } };
	await showFrame({ ...ui, location: tab, sdk, fetchItem: (path, opts) => fetch(base + path, opts) });
	assert.equal(ui.button.hidden, false);
	assert.equal(ui.button.textContent, 'Заявка №7');
	assert.deepEqual(opened, []);
	ui.button.onclick();
	assert.deepEqual(opened, ['chat13657']);
	assert.deepEqual(calls, [
		{ url: portalUrl + '/rest/profile', params: { auth: 'test-user-token' } },
		{ url: portalUrl + '/rest/im.chat.get', params: { ENTITY_TYPE: 'CRM', ENTITY_ID: 'DYNAMIC_1388|7', auth: 'test-user-token' } },
		{ url: portalUrl + '/rest/im.dialog.get', params: { DIALOG_ID: 'chat13657', auth: 'test-user-token' } }
	]);
});

test('без OAuth и для другого пользователя сервер скрывает данные пилота', async t => {
	const { base, calls } = await start(t, { profile: { result: { ID: '55', ADMIN: true } } });
	const path = base + '/requests/item?userId=1&DOMAIN=another.example';
	for (const [headers, expected] of [[{}, 401], [{ Authorization: 'Bearer another-user' }, 403]]) {
		const response = await fetch(path, { method: 'POST', headers });
		assert.equal(response.status, expected);
		assert.doesNotMatch(await response.text(), /13657|№7/);
	}
	assert.equal(calls.length, 1);
});

test('строка скрыта при изменении связи или утрате доступа к чату', async t => {
	for (const [chatId, expected] of [[1309, 409], [13657, 403]]) {
		const { base } = await start(t, {
			profile: { result: { ID: 1 } }, 'im.chat.get': { result: { ID: chatId } },
			'im.dialog.get': { error: 'ACCESS_ERROR' }
		});
		const ui = controls();
		await showFrame({ ...ui, location: tab, sdk: { getAuth: () => ({ access_token: 'test' }) },
			fetchItem: async (path, options) => {
				const result = await fetch(base + path, options);
				assert.equal(result.status, expected);
				return result;
			} });
		assert.equal(ui.button.hidden, true);
		assert.equal(ui.button.onclick, undefined);
		assert.doesNotMatch(ui.status.textContent, /13657|№7/);
	}
});

test('установка и открытие настроек сами не регистрируют вкладку', async () => {
	let finished = false;
	const ui = controls();
	await showFrame({ ...ui, location: { pathname: '/requests/install' }, sdk: { installFinish: () => { finished = true; } } });
	assert.equal(finished, false);
	ui.button.onclick();
	assert.equal(finished, true);
	for (const admin of [true, false]) {
		const ui = controls();
		const sdk = { callMethod(method, params, callback) {
			assert.equal(method, 'profile');
			callback({ error: () => false, data: () => ({ ADMIN: admin }) });
		} };
		await showFrame({ ...ui, location: { pathname: '/requests/admin' }, sdk });
		assert.equal(ui.button.hidden, !admin);
	}
});

test('повторное включение и потеря ответа после регистрации сохраняют один обработчик', async () => {
	const handler = 'https://app.example/requests/tab';
	const bindings = [];
	let writes = 0;
	const sdk = { callMethod(method, params, callback) {
		if (method === 'placement.get') return callback({ error: () => false, data: () => bindings });
		assert.equal(method, 'placement.bind');
		assert.deepEqual(params, { PLACEMENT: 'IM_NAVIGATION', TITLE: 'Requests', HANDLER: handler,
			OPTIONS: { iconName: 'fa-comments', role: 'USER', extranet: 'N' } });
		writes++;
		bindings.push({ placement: params.PLACEMENT, handler: params.HANDLER });
		callback({ error: () => 'response lost' });
	} };
	await registerTab(sdk, handler);
	await registerTab(sdk, handler);
	assert.equal(writes, 1);
});
