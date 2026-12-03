import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import BitrixClient from '../../shared/bitrix/client.js';
import { loadBitrixConfig } from '../../shared/config.js';

const page = readFileSync(new URL('./frame.html', import.meta.url));
const script = readFileSync(new URL('./frame.js', import.meta.url));
const framePaths = new Set(['/requests/install', '/requests/admin', '/requests/tab']);
const pilot = { userId: '1', itemId: 7, entityTypeId: 1388, chatId: 13657 };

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
		if (path !== '/requests/item') return send(404, 'text/plain', 'Страница не найдена.');
		if (req.method !== 'POST') return send(405, 'text/plain', 'Требуется POST.');

		const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '')?.[1];
		if (!token) return send(401, 'text/plain', 'Откройте вкладку в Битрикс24.');
		const client = new BitrixClient({ portalUrl: portal.origin, accessToken: token, fetchClient });
		try {
			const profile = await client.DoRequest('profile');
			if (String(profile.result?.ID) !== pilot.userId) return send(403, 'text/plain', 'Доступ закрыт.');
			const chat = await client.DoRequest('im.chat.get', {
				ENTITY_TYPE: 'CRM', ENTITY_ID: `DYNAMIC_${pilot.entityTypeId}|${pilot.itemId}`
			});
			if (Number(chat.result?.ID) !== pilot.chatId) return send(409, 'text/plain', 'Привязка чата заявки изменилась.');
			const dialogId = `chat${pilot.chatId}`;
			await client.DoRequest('im.dialog.get', { DIALOG_ID: dialogId });
			return send(200, 'application/json', JSON.stringify({ title: `Заявка №${pilot.itemId}`, dialogId }));
		} catch (error) {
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
