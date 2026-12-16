import { atStage } from './diagnostics.js';
import { createHash } from 'node:crypto';
import { isReady, stageId, nextStage } from './queue.js';
import { documentField, sourceVersion } from './upload.js';
import { files } from './verified-files.js';
import { createPublisher, checkUploadedFiles, reportPrefix, reportField } from './publish.js';
import { classifyInventory, ruleVersions } from './classify.js';
import { readReportCalculation } from './reports.js';

export function createCycle({ client, readFile, upload, classification, reconcileDelayMs }) {
	const { model, createResponse } = classification;
	if (!model || typeof createResponse !== 'function') throw new Error('Для полного цикла требуется клиент классификации');
	const publish = createPublisher({ client, readFile, reconcileDelayMs });
	return async (id, job) => {
		const uploaded = await atStage('UPLOAD', () => upload(id, job));
		const stage = job?.finished ? nextStage : stageId;
		async function currentCard() {
			const { result: { item } } = await client.DoRequest('crm.item.get', { entityTypeId: 1134, id });
			if (!isReady(item, stage) || sourceVersion(item) !== uploaded.version) throw new Error('Отправка изменилась');
			checkUploadedFiles(item, uploaded);
			return item;
		}

		const current = await currentCard();
		const name = reportPrefix(id, uploaded.version) + '-расчёт.xlsx';
		let result;
		for (const ref of files(current, reportField)) {
			const file = await readFile(ref);
			if (file.name !== name) continue;
			if (result) throw new Error('Несколько рапортов для одной отправки');
			await job?.progress?.checkReport(model, ruleVersions);
			result = await readReportCalculation(file.data, uploaded.inventory);
		}
		if (!result && job?.finished) throw new Error('На второй стадии отсутствует расчёт');
		if (!result) {
			const byId = new Map(files(current, documentField).map(f => [String(f.id), f]));
			const count = uploaded.inventory.length;
			let lastUpdate = Date.now();
			await job?.showProgress?.('Проверено документов 0 из ' + count);
			result = await classifyInventory(uploaded.inventory, async row => {
				const { data } = await atStage('READ_DOCUMENT', () => readFile(byId.get(String(row.fileId))),
					{ scope:'document', position:row.position, code:'DOWNLOAD_FAILED' });
				if (data.length !== row.size || createHash('sha256').update(data).digest('hex') !== row.sha256) {
					throw new Error('Файл для классификации расходится с описью');
				}
				return data;
			}, { model, onProgress: job?.showProgress && (async done => {
				// Limit CRM writes for many small files, but refresh during long runs.
				if (done !== count && Date.now() - lastUpdate < 15000) return;
				await job.showProgress('Проверено документов ' + done + ' из ' + count);
				lastUpdate = Date.now();
			}), stopOnReview:true, progress: job?.progress, createResponse: async request => {
				await currentCard();
				job?.assertConnected?.();
				const response = await createResponse(request);
				if (job?.assertCurrent) {
					await job.assertCurrent();
					await currentCard();
				}
				return response;
			} });
		}
		if (result.units === null) throw new Error('Расчёт требует ручной проверки');
		await job?.showProgress?.('Подготовка рапортов. Проверено документов ' + uploaded.inventory.length + ' из ' + uploaded.inventory.length);
		return atStage('PUBLISH', () => publish(id, uploaded, result, job), { code:'PUBLICATION_FAILED' });
	};
}
