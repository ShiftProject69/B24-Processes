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
		const data = typeof results[method] === 'function' ? results[method](params) : results[method];
		if (!data) throw new Error('Unexpected REST method');
		return Response.json(data, { status: data.error ? 403 : 200 });
	} });
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => new Promise(resolve => server.close(resolve)));
	return { base: 'http://127.0.0.1:' + server.address().port, calls };
}

function controls() {
	const groups = {};
	for (const [key, label] of [['open', 'Открытые'], ['closed', 'Закрытые'], ['reply', 'Требуют ответа']]) {
		const rows = [];
		groups[key] = { rows, filter: { textContent: label, setAttribute(name, value) { this[name] = value; } },
			list: { hidden: key !== 'open', ownerDocument: { createElement: () => ({}) }, append: row => rows.push(row),
				replaceChildren: () => { rows.length = 0; }, get childElementCount() { return rows.length; } } };
	}
	return { status: { hidden: false }, button: { hidden: true }, filters: { hidden: true }, search: { value: '' }, groups };
}

test('открытие строки №7 вызывает мессенджер после проверки OAuth и связи с чатом', async t => {
	const title = 'closed: #7 SV2BQYTHN1 G.L.A.S. INTERNATIONAL SPÓŁKA Z OGRANICZONĄ ODPOWIEDZIALNOŚCIĄ TEST';
	let conversation = [{ id: 8, author_id: 24 }, { id: 9, author_id: '271', text: '', params: { FILE_ID: [6] } }];
	const { base, calls } = await start(t, {
		profile: ({ auth }) => ({ result: { ID: auth === 'second-employee' ? 13 : '1' } }),
		'crm.item.list': ({ filter, order, entityTypeId, select }) => {
			assert.deepEqual(order, { id: 'DESC' });
			assert.deepEqual(select, ['id', 'title', 'categoryId', 'stageId']);
			assert.equal(entityTypeId, 1388);
			const items = filter['<id'] === 8 ? [
				{ id: 7, title, categoryId: 509, stageId: 'won' }, { id: 6, title: 'Нет чата' }, { id: 5, title: 'Нет доступа' },
				{ id: 4, title: 'Заявка второго сотрудника', categoryId: 509, stageId: 'won' },
				{ id: 3, title: 'closed: <новое название>', categoryId: 509, stageId: 'answered' },
				{ id: 2, title: 'Без префикса', categoryId: 510, stageId: 'answered' }
			] : Array.from({ length: 50 }, (_, i) => ({ id: 57 - i, title: 'Нет чата' }));
			return { result: { items } };
		},
		'crm.status.list': ({ filter, start }) => {
			if (filter.ENTITY_ID === 'DYNAMIC_1388_STAGE_510') return { result: [{ STATUS_ID: 'answered', SEMANTICS: 'F' }] };
			assert.equal(filter.ENTITY_ID, 'DYNAMIC_1388_STAGE_509');
			return start === 0 ? { result: [{ STATUS_ID: 'won', SEMANTICS: 'S' }], next: 50 }
				: { result: [{ STATUS_ID: 'answered', SEMANTICS: null }] };
		},
		batch: ({ cmd }) => {
			if (cmd.chat12779 && !cmd.chat13657) {
				assert.deepEqual(Object.keys(cmd), ['chat12779']);
				const command = cmd.chat12779;
				if (command === 'im.dialog.get?DIALOG_ID=chat12779') {
					return { result: { result: { chat12779: { last_message_id: 35, unread_id: 5 } }, result_error: [] } };
				}
				if (conversation === null) return { result: { result: {}, result_error: { chat12779: { error: 'ACCESS_ERROR' } } } };
				let messages = conversation;
				if (command === 'im.dialog.messages.get?DIALOG_ID=chat12779&LAST_ID=36&LIMIT=20') {
					messages = Array.from({ length: 20 }, (_, i) => ({ id: 35 - i, author_id: i % 2 ? 55 : 0 }));
				} else {
					assert.equal(command, 'im.dialog.messages.get?DIALOG_ID=chat12779&LAST_ID=16&LIMIT=20');
				}
				return { result: { result: { chat12779: { messages } }, result_error: [] } };
			}
			if (cmd.item_57) return { result: { result: Object.fromEntries(Object.keys(cmd).map(k => [k, null])), result_error: [] } };
			if (cmd.item_7) {
				assert.equal(decodeURIComponent(cmd.item_7), 'im.chat.get?ENTITY_TYPE=CRM&ENTITY_ID=DYNAMIC_1388|7');
				return { result: { result: { item_7: { ID: 13657 }, item_6: null, item_5: { ID: 55 },
					item_4: { ID: 44 }, item_3: { ID: 12779 }, item_2: { ID: 22 } }, result_error: [] } };
			}
			assert.equal(cmd.chat13657, 'im.chat.user.list?CHAT_ID=13657');
			return { result: { result: { chat13657: [13, 1], chat44: [13], chat12779: ['1'], chat22: [1] },
				result_error: { chat55: { error: 'ACCESS_ERROR' } } } };
		}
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
	assert.equal(ui.status.hidden, true);
	const { open, closed } = ui.groups;
	assert.equal(ui.filters.hidden, false);
	assert.equal(open.filter.textContent, 'Открытые (1)');
	assert.equal(closed.filter.textContent, 'Закрытые (2)');
	assert.equal(open.list.hidden, false);
	assert.equal(closed.list.hidden, true);
	assert.deepEqual(open.rows.map(row => row.textContent), ['closed: <новое название>']);
	open.rows[0].onclick();
	closed.filter.onclick();
	assert.equal(closed.list.hidden, false);
	assert.equal(open.list.hidden, true);
	assert.equal(closed.filter['aria-pressed'], 'true');
	assert.deepEqual(closed.rows.map(row => row.textContent), [title, 'Без префикса']);
	closed.rows[0].onclick();
	assert.deepEqual(opened, ['chat12779', 'chat13657']);
	assert.equal(calls.length, 13);
	assert.ok(calls.every(({ url, params }) => url.startsWith(portalUrl + '/rest/') && params.auth === 'test-user-token'));
	const { reply } = ui.groups;
	reply.filter.onclick();
	assert.equal(reply.filter.textContent, 'Требуют ответа (1)');
	assert.equal(open.list.hidden, true);
	assert.equal(reply.list.hidden, false);
	assert.equal(reply.rows[0].textContent, open.rows[0].textContent);
	reply.rows[0].onclick();
	assert.equal(opened.at(-1), 'chat12779');

	const setQuery = value => { ui.search.value = value; ui.search.oninput(); };
	setQuery('  НОВОЕ   название ');
	assert.equal(open.filter.textContent, 'Открытые (1)');
	assert.equal(reply.filter.textContent, 'Требуют ответа (1)');
	assert.equal(closed.filter.textContent, 'Закрытые (0)');
	closed.filter.onclick();
	assert.match(ui.status.textContent, /По вашему запросу/);
	setQuery('#7');
	assert.deepEqual(closed.rows.map(row => row.textContent), [title]);
	closed.rows[0].onclick();
	assert.equal(opened.at(-1), 'chat13657');
	setQuery('spolka');
	assert.deepEqual(closed.rows.map(row => row.textContent), [title]);
	setQuery('префикса');
	assert.deepEqual(closed.rows.map(row => row.textContent), ['Без префикса']);
	setQuery('');
	assert.equal(closed.filter.textContent, 'Закрытые (2)');
	assert.equal(calls.length, 13);

	const other = controls();
	const firstCall = calls.length;
	await showFrame({ ...other, location: tab, sdk: { ...sdk, getAuth: () => ({ access_token: 'second-employee' }) },
		fetchItem: (path, opts) => fetch(base + path + (path.includes('?') ? '&' : '?') + 'userId=1', opts) });
	assert.ok(calls.slice(firstCall).every(({ params }) => params.auth === 'second-employee'));
	assert.deepEqual(other.groups.closed.rows.map(row => row.textContent), [title, 'Заявка второго сотрудника']);
	assert.deepEqual(Object.values(other.groups).map(({ filter }) => filter.textContent),
		['Открытые (0)', 'Закрытые (2)', 'Требуют ответа (0)']);

	conversation.push({ id: 10, author_id: 24 });
	for (const history of [conversation, [], null]) {
		conversation = history;
		const fresh = controls();
		await showFrame({ ...fresh, location: tab, sdk, fetchItem: (path, opts) => fetch(base + path, opts) });
		fresh.groups.reply.filter.onclick();
		assert.equal(fresh.groups.open.rows.length, 1);
		assert.equal(fresh.groups.reply.rows.length, 0);
		assert.equal(fresh.groups.reply.filter.textContent, history ? 'Требуют ответа (0)' : 'Требуют ответа (0+)');
		assert.match(fresh.status.textContent, history ? /Нет заявок/ : /недоступна/);
	}
});

test('без OAuth или подтверждённого ID сервер не запрашивает заявки', async t => {
	const { base, calls } = await start(t, { profile: { result: {} } });
	const path = base + '/requests/items?userId=1&DOMAIN=another.example';
	for (const [headers, expected] of [[{}, 401], [{ Authorization: 'Bearer another-user' }, 403]]) {
		const response = await fetch(path, { method: 'POST', headers });
		assert.equal(response.status, expected);
		assert.doesNotMatch(await response.text(), /13657|№7/);
	}
	assert.equal(calls.length, 1);
});

test('пустой список и ошибки прав или REST различимы во вкладке', async t => {
	for (const [result, batch, message] of [
		[{ result: { items: [] } }, null, /Нет доступных/],
		[{ error: 'insufficient_scope' }, null, /CRM/],
		[{ result: { items: [{ id: 7, title: 'Скрытая заявка' }] } },
			{ result: { result: [], result_error: { item_7: { error: 'QUERY_LIMIT_EXCEEDED' } } } }, /Не удалось/]
	]) {
		const { base } = await start(t, { profile: { result: { ID: '1' } }, 'crm.item.list': result, batch });
		const ui = controls();
		await showFrame({ ...ui, location: tab, sdk: { getAuth: () => ({ access_token: 'test' }) },
			fetchItem: (path, options) => fetch(base + path, options) });
		assert.ok(Object.values(ui.groups).every(group => group.rows.length === 0));
		assert.match(ui.status.textContent, message);
		if (!ui.filters.hidden) {
			ui.groups.closed.filter.onclick();
			assert.equal(ui.status.textContent, 'Нет доступных закрытых заявок.');
		}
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
