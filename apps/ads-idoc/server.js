import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { loadBitrixConfig } from '../../shared/config.js';
import BitrixClient from '../../shared/bitrix/client.js';
import { openReport, pruneReports } from '../../shared/runReport.js';
import { createProcessor } from './handler.js';

export function webhookServer({ secret, processItem, reportDirectory }) {
	if (!secret) throw new Error('Заполните ADS_IDOC_WEBHOOK_SECRET.');
	const expected = Buffer.from(secret);
	return createServer(async (req, res) => {
		req.resume();
		let report;
		let cardId;
		let step = 'received';
		const record = async (event, details = {}) => {
			await report?.write(event, { cardId, ...details });
		};
		const reply = (code, data) => {
			res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
			res.end(JSON.stringify(data));
		};
		try {
			const url = new URL(req.url, 'http://localhost');
			if (url.pathname !== '/hooks/ads-idoc') return reply(404, { status: 'not-found' });
			if (!['POST', 'GET'].includes(req.method)) return reply(405, { status: 'method-not-allowed' });
			const token = Buffer.from(url.searchParams.get('key') || '');
			if (token.length !== expected.length || !timingSafeEqual(token, expected)) return reply(403, { status: 'forbidden' });
			if (reportDirectory) report = await openReport(reportDirectory, 'idoc');
			const id = url.searchParams.get('id');
			if (!/^[1-9]\d*$/.test(id || '') || !Number.isSafeInteger(Number(id))) {
				await record('invalid-id');
				return reply(400, { status: 'invalid-id' });
			}
			cardId = id;
			await record('received');
			const result = await processItem(id, async (stage, counts) => {
				step = stage;
				await record(stage, counts);
			});
			await record(result.status, result.fieldNames ? { fieldCount: result.fieldNames.length } : {});
			reply(result.status === 'missing-scan-or-date' ? 422 : 200, result);
		} catch (error) {
			await record('failed', { step, upstreamStatus: Number.isInteger(error.status) ? error.status : undefined }).catch(() => {});
			reply(502, { status: 'processing-failed' });
		} finally {
			await report?.close().catch(() => {});
		}
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const config = loadBitrixConfig();
	const options = { portalUrl: config.portalUrl, key: process.env.ADS_IDOC_OPENAI_API_KEY, model: process.env.ADS_IDOC_OPENAI_MODEL };
	if (!options.key || !options.model) throw new Error('Заполните настройки ADS_IDOC_OPENAI в .env.');
	const client = new BitrixClient(config);
	const processItem = createProcessor({ client, options, write: process.env.ADS_IDOC_WRITE === 'true' });
	const reportDirectory = '/var/log/b24-processes/ads-idoc';
	await pruneReports(reportDirectory, 'idoc');
	setInterval(() => pruneReports(reportDirectory, 'idoc').catch(() => console.error('ADS:iDOC report cleanup failed')), 3600000).unref();
	webhookServer({ secret: process.env.ADS_IDOC_WEBHOOK_SECRET, processItem, reportDirectory }).listen(
		Number(process.env.ADS_IDOC_PORT || 3011), '127.0.0.1');
}
