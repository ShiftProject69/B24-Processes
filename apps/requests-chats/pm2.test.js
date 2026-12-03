import test from 'node:test';
import assert from 'node:assert/strict';
import { Server } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ecosystem from '../../ecosystem.config.cjs';

test('PM2 открывает HTTP-порт Requests при импорте настроенной точки входа', async t => {
	const app = ecosystem.apps.find(app => app.name === 'requests-chats');
	const listen = t.mock.method(Server.prototype, 'listen', () => {});
	process.env.pm_exec_path = resolve(app.cwd, app.script);
	process.env.BITRIX_PORTAL_URL = 'https://portal.example';
	process.env.REQUESTS_PORT = '3012';
	await import(pathToFileURL(process.env.pm_exec_path));
	assert.deepEqual(listen.mock.calls.map(call => call.arguments), [[3012, '127.0.0.1']]);
});
