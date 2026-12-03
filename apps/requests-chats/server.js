import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import BitrixClient from '../../shared/bitrix/client.js';
import { loadBitrixConfig } from '../../shared/config.js';

const page = readFileSync(new URL('./frame.html', import.meta.url));
const script = readFileSync(new URL('./frame.js', import.meta.url));
const framePaths = new Set(['/requests/install', '/requests/admin', '/requests/tab']);
const pilotUserId = '1';
const entityTypeId = 1388;

async function batch(client, commands) {
	if (!Object.keys(commands).length) return {};
	const { result } = await client.DoRequest('batch', { halt: 0, cmd: commands });
	for (const { error } of Object.values(result.result_error)) {
		if (error !== 'ACCESS_ERROR') throw Object.assign(new Error('Ошибка запроса к Битрикс24'), { code: error });
	}
	for (const key of Object.keys(commands)) {
		if (!Object.hasOwn(result.result, key) && !Object.hasOwn(result.result_error, key)) {
			throw new Error('Неполный ответ Битрикс24');
		}
	}
	return result.result;
}

async function loadStageGroups(client, categoryId) {
	const groups = new Map();
	let start = 0;
	do {
		const page = await client.DoRequest('crm.status.list', {
			filter: { ENTITY_ID: `DYNAMIC_${entityTypeId}_STAGE_${categoryId}` },
			order: { ID: 'ASC' }, start
		});
		for (const { STATUS_ID, SEMANTICS } of page.result) {
			if (SEMANTICS === 'S' || SEMANTICS === 'F') groups.set(STATUS_ID, 'closed');
			if (SEMANTICS === null || SEMANTICS === '') groups.set(STATUS_ID, 'open');
		}
		start = page.next;
	} while (start != null);
	return groups;
}

async function listRequests(client, before) {
	const { result: { items } } = await client.DoRequest('crm.item.list', {
		entityTypeId, select: ['id', 'title', 'categoryId', 'stageId'], order: { id: 'DESC' },
		filter: before ? { '<id': Number(before) } : {}, start: -1
	});
	const lookups = {};
	for (const { id } of items) {
		const params = new URLSearchParams({ ENTITY_TYPE: 'CRM', ENTITY_ID: `DYNAMIC_${entityTypeId}|${id}` });
		lookups['item_' + id] = 'im.chat.get?' + params;
	}
	const chats = await batch(client, lookups);
	const membership = {};
	for (const chat of Object.values(chats)) {
		if (chat?.ID) membership['chat' + chat.ID] = 'im.chat.user.list?CHAT_ID=' + encodeURIComponent(chat.ID);
	}
	const members = await batch(client, membership);
	const rows = [];
	const categories = new Map();
	for (const { id, title, categoryId, stageId } of items) {
		const dialogId = 'chat' + chats['item_' + id]?.ID;
		if (!members[dialogId]?.some(member => String(member) === pilotUserId)) continue;
		if (!categories.has(categoryId)) categories.set(categoryId, await loadStageGroups(client, categoryId));
		const group = categories.get(categoryId).get(stageId);
		if (!group) throw new Error('В справочнике CRM не найдена группа стадии заявки.');
		rows.push({ title: title?.trim() ? title : `Заявка №${id}`, dialogId, group });
	}
	return { items: rows, next: items.length === 50 ? items.at(-1).id : null };
}

export function createRequestsServer({ portalUrl, fetchClient = fetch }) {
	const portal = new URL(portalUrl);
	if (portal.protocol !== 'https:') throw new Error('Для BITRIX_PORTAL_URL требуется HTTPS.');

	return createServer(async (req, res) => {
		const path = req.url.split('?')[0];
		req.resume();
		res.setHeader('Cache-Control', 'no-store');
		res.setHeader('Content-Security-Policy', `frame-ancestors ${portal.origin}`);
		res.setHeader('X-Content-Type-Options', 'nosniff');
		res.setHeader('Referrer-Policy', 'no-referrer');
		const send = (status, type, content) => {
			res.writeHead(status, { 'Content-Type': type + '; charset=utf-8' });
			res.end(content);
		};

		if (framePaths.has(path) && ['GET', 'POST'].includes(req.method)) {
			return send(200, 'text/html', page);
		}
		if (path === '/requests/frame.js' && req.method === 'GET') return send(200, 'text/javascript', script);
		if (path !== '/requests/items') return send(404, 'text/plain', 'Страница не найдена.');
		if (req.method !== 'POST') return send(405, 'text/plain', 'Требуется POST.');

		const before = new URL(req.url, 'http://localhost').searchParams.get('before');
		if (before !== null && !/^[1-9]\d{0,14}$/.test(before)) return send(400, 'text/plain', 'Некорректная страница.');
		const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '')?.[1];
		if (!token) return send(401, 'text/plain', 'Откройте вкладку в Битрикс24.');
		const client = new BitrixClient({ portalUrl: portal.origin, accessToken: token, fetchClient });
		try {
			const profile = await client.DoRequest('profile');
			if (String(profile.result?.ID) !== pilotUserId) return send(403, 'text/plain', 'Доступ закрыт.');
			return send(200, 'application/json', JSON.stringify(await listRequests(client, before)));
		} catch (error) {
			if (error.code === 'insufficient_scope') return send(403, 'text/plain', 'Проверьте права локального приложения: CRM и «Чат и уведомления».');
			if (error.status === 401) return send(401, 'text/plain', 'Проверьте авторизацию и права приложения в Битрикс24.');
			if (error.status === 403 || error.code === 'ACCESS_ERROR') return send(403, 'text/plain', 'Доступ закрыт.');
			return send(502, 'text/plain', 'Не удалось получить данные из Битрикс24. Откройте вкладку повторно.');
		}
	});
}

// В fork-режиме PM2 запускает свою обёртку и импортирует модуль по pm_exec_path.
const entryPath = process.env.pm_exec_path || process.argv[1];
if (entryPath && import.meta.url === pathToFileURL(entryPath).href) {
	const { portalUrl } = loadBitrixConfig();
	createRequestsServer({ portalUrl }).listen(Number(process.env.REQUESTS_PORT || 3012), '127.0.0.1');
}
