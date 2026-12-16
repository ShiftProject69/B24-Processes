import { statusWriter } from './processing-status.js';
import { inventoryByteLimit } from './inventory.js';
import { processJob } from './jobs.js';
import { createQueue } from './queue.js';
import { createCycle } from './cycle.js';
import { createFileUploader, archiveField } from './upload.js';

export { archiveField };

function downloadName(file, disposition) {
	const extended = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;\s]+)/i.exec(disposition);
	if (extended) return decodeURIComponent(extended[1]);
	const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(disposition);
	const name = file.name || plain?.[1]?.replace(/\\(["\\])/g, '$1') || plain?.[2]?.trim();
	if (!name) throw new Error('В ответе портала отсутствует имя файла');
	return name;
}

export function portalFileReader(portalUrl, fetchClient = fetch) {
	const origin = new URL(portalUrl).origin;
	return async file => {
		if (!file.urlMachine) throw new Error('В карточке отсутствует ссылка для скачивания');
		const url = new URL(file.urlMachine, origin);
		if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) {
			throw new Error('Недопустимый адрес файла');
		}
		const response = await fetchClient(url, { redirect: 'error', signal: AbortSignal.timeout(60000) });
		try {
			if (!response.ok || !response.body) throw Object.assign(new Error('Ошибка скачивания файла: ' + response.status), { status:response.status });
			const name = downloadName(file, response.headers.get('content-disposition') || '');
			const chunks = [];
			let size = 0;
			for await (const chunk of response.body) {
				size += chunk.length;
				if (size > inventoryByteLimit) throw new Error('Превышен лимит размера файла');
				chunks.push(chunk);
			}
			return { name, data: Buffer.concat(chunks, size) };
		} finally {
			await response.body?.cancel().catch(() => {});
		}
	};
}

export function createProcessingQueue({ client, jobs, ids, write = false, portalUrl, fetchClient, partLimit, reconcileDelayMs, onError, classification, validateInventory }) {
	let onReady = id => console.log('AS:DFC crm.item.list ready', id);
	if (write === true) {
		const readFile = portalFileReader(portalUrl, fetchClient);
		const upload = createFileUploader({ client, readFile, zipField: archiveField, partLimit, reconcileDelayMs, validateInventory });
		onReady = classification ? createCycle({ client, readFile, upload, classification, reconcileDelayMs }) : upload;
	}
	if (jobs && (!write || !classification || ids)) throw new Error('Для очереди PostgreSQL нужен полный цикл по вебхуку');
	return createQueue({ client, ids, onReady, onError, jobs,
		runJob: id => processJob(jobs, client, id, onReady, statusWriter(client, id)) });
}
