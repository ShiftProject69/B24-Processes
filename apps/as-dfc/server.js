import { loadBitrixConfig } from '../../shared/config.js';
import BitrixClient from '../../shared/bitrix/client.js';
import { createProcessingQueue } from './processing-queue.js';
import { startPolling } from './queue.js';
import { webhookServer } from './webhook.js';

import { pilotOptions } from './pilot-mode.js';

const config = loadBitrixConfig();
const ids = (process.env.AS_DFC_PILOT_IDS || '').split(',').map(value => value.trim());
if (!ids.every(id => /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)))) {
	throw new Error('Заполните AS_DFC_PILOT_IDS положительными ID через запятую.');
}
const queue = createProcessingQueue({
	client: new BitrixClient(config),
	ids: ids.map(Number),
	portalUrl: config.portalUrl,
	...await pilotOptions(process.env)
});
const server = webhookServer({ queue, secret: process.env.AS_DFC_WEBHOOK_SECRET });
server.listen(Number(process.env.AS_DFC_PORT || 3013), '127.0.0.1', () => {
	const timer = startPolling(queue);
	server.once('close', () => clearInterval(timer));
});
