import { loadBitrixConfig } from '../../shared/config.js';
import BitrixClient from '../../shared/bitrix/client.js';
import { createProcessingQueue } from './processing-queue.js';
import { startPolling } from './queue.js';
import { webhookServer } from './webhook.js';
import { verifyDatabase, queuePool } from './database.js';
import { startCleanup } from './cleanup.js';
import { createJobStore } from './jobs.js';
import { verifySchema } from './schema.js';
import { pilotOptions } from './pilot-mode.js';

const config = loadBitrixConfig();
await verifyDatabase(process.env.AS_DFC_DATABASE_URL);
const options = await pilotOptions(process.env);
// The 75 MB pilot sends ZIP bytes as base64 to CRM. Allow large transfers on this application only.
const fetchClient = options.classification && options.classification.model !== 'fixture'
	? (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(240_000) })
	: fetch;
const client = new BitrixClient({ ...config, fetchClient });
await verifySchema(client);
// Diagnostic and upload-only modes never claim full-cycle jobs.
const pool = options.write && options.classification ? queuePool(process.env.AS_DFC_DATABASE_URL) : null;
const queue = createProcessingQueue({
	jobs: pool && createJobStore(pool),
	fetchClient,
	client,
	portalUrl: config.portalUrl,
	...options
});
const server = webhookServer({ queue, secret: process.env.AS_DFC_WEBHOOK_SECRET });
server.listen(Number(process.env.AS_DFC_PORT || 3013), '127.0.0.1', () => {
	const timer = startPolling(queue);
	const cleanupTimer = pool && startCleanup(pool);
	server.once('close', () => {
		clearInterval(timer);
		if (cleanupTimer) clearInterval(cleanupTimer);
		void pool?.end();
	});
});
