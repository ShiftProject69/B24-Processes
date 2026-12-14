import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

export function webhookServer({ secret, queue }) {
	if (!secret) throw new Error('Заполните AS_DFC_WEBHOOK_SECRET.');
	const expected = Buffer.from(secret);
	return createServer(async (req, res) => {
		req.resume();
		const reply = status => { res.writeHead(status, { 'Cache-Control': 'no-store' }); res.end(); };
		let url;
		try {
			url = new URL(req.url, 'http://localhost');
		} catch {
			return reply(400);
		}
		if (url.pathname !== '/webhooks/as-dfc') return reply(404);
		const bpKey = url.searchParams.get('key');
		if (req.method !== 'POST' && !(req.method === 'GET' && bpKey !== null)) return reply(405);
		const auth = req.headers.authorization;
		const key = Buffer.from(auth === undefined ? bpKey || '' : auth.startsWith('Bearer ') ? auth.slice(7) : '');
		if (key.length !== expected.length || !timingSafeEqual(key, expected)) return reply(403);
		const id = url.searchParams.get('id');
		if (!/^[1-9]\d*$/.test(id || '') || !Number.isSafeInteger(Number(id))) return reply(400);
		try {
			reply(await queue.enqueue(Number(id)) ? 202 : 404);
		} catch {
			reply(503);
		}
	});
}
