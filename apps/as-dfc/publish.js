import { ruleVersions } from './classify.js';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createReports } from './reports.js';
import { sourceVersion, sourceField, documentField, archiveField } from './upload.js';
import { files, verifiedFiles } from './verified-files.js';
import { isReady, nextStage } from './queue.js';

export const reportField = 'ufCrm233_1796867043783';
export const unitsField = 'ufCrm233_1796867065682';
export { nextStage };
const digest = data => createHash('sha256').update(data).digest('hex');

export function reportPrefix(id, version) {
	return 'DFC-' + id + '-' + digest(version).slice(0, 16);
}

export function reportContext(id, item) {
	return {
		cardId: String(id),
		shiftVersion: String(item.ufCrm233ShiftReportVersion ?? '').trim() || '—',
		fingerprint: digest(sourceVersion(item)),
		tariff: ruleVersions.tariff,
		attachments: files(item, sourceField).length
	};
}

export function checkUploadedFiles(item, uploaded) {
	for (const [field, expected] of [[archiveField, uploaded.parts], [documentField, uploaded.inventory]]) {
		const present = new Set(files(item, field).map(f => String(f.id)));
		if (expected.some(f => !present.has(String(f.fileId)))) throw new Error('Файловый комплект изменился');
	}
}

export function createPublisher({ client, readFile, reconcileDelayMs = 1000 }) {
	const active = new Set();

	async function publish(id, uploaded, result, job) {
		const target = { entityTypeId: 1134, id };
		const read = async () => (await client.DoRequest('crm.item.get', target)).result.item;
		const initial = await read();
		const finished = initial.stageId === nextStage;
		if (uploaded.verifyOnly && !finished) throw new Error('Стадия изменилась во время сверки');
		let allowNextStage = finished;

		if (String(uploaded.cardId) !== String(id) || !uploaded.parts.length || !uploaded.inventory.length ||
			uploaded.inventory.length !== result.files.length || uploaded.inventory.some((row, i) =>
				['position','path','sha256','size','sourceId'].some(key => String(row[key]) !== String(result.files[i][key])))) {
			throw new Error('Расчёт расходится с подтверждённой описью');
		}
		function checkCard(item) {
			const completed = allowNextStage && item.stageId === nextStage && Number(item.categoryId) === 395 &&
				String(item.ufCrm233ShiftIntakeState) === '10323';
			if ((!isReady(item) && !completed) || (finished && !completed) || sourceVersion(item) !== uploaded.version) {
				throw new Error('Стадия, статус или отправка изменились');
			}
			checkUploadedFiles(item, uploaded);
		}

		checkCard(initial);
		const reportDate = new Date(initial.ufCrm233ShiftSubmittedAt || initial.createdTime);
		if (!Number.isFinite(reportDate.getTime())) throw new Error('Не определена дата отправки или создания карточки');
		const metadata = reportContext(id, initial);
		const context = result.context === undefined ? metadata : result.context;
		// SHIFT version is descriptive. Restore its original snapshot even if populated later.
		if (context && ['cardId', 'fingerprint', 'tariff', 'attachments'].some(key => context[key] !== metadata[key])) {
			throw new Error('Сводка рапорта расходится с карточкой или тарифом');
		}
		const reports = await createReports(result, reportDate, context);
		const prefix = reportPrefix(id, uploaded.version);
		const writer = verifiedFiles({ client, readFile, destinations: [reportField], initial, target, read, checkCard, reconcileDelayMs, assertCurrent:job?.assertCurrent });
		const hasTotal = item => {
			const value = item[unitsField];
			return (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number(value) === result.units;
		};
		const emptyTotal = item => Object.hasOwn(item, unitsField) && [null, ''].includes(item[unitsField]);
		async function verifyReports(allowAdd) {
			for (const ext of ['xlsx', 'pdf']) {
				const fileId = await writer.ensureFile(reportField, prefix + '-расчёт.' + ext, reports[ext], digest(reports[ext]), allowAdd);
				if (allowAdd && !files(initial, reportField).some(f => String(f.id) === String(fileId))) await job?.reportFile?.(fileId);
			}
		}
		async function writeThenRead(fieldsToWrite) {
			await job?.assertCurrent?.();
			try {
				await client.DoRequest('crm.item.update', { ...target, fields: fieldsToWrite });
			} catch {
				await delay(reconcileDelayMs);
			}
			const latest = await read();
			writer.checkFields(latest);
			return latest;
		}

		if (!hasTotal(initial) && !emptyTotal(initial)) throw new Error('Конфликт существующего итога');
		await verifyReports(!finished);
		let current = await read();
		writer.checkFields(current);
		if (!hasTotal(current)) {
			if (finished || !emptyTotal(current)) throw new Error('Конфликт итога');
			current = await writeThenRead({ [unitsField]: result.units });
			if (!hasTotal(current)) throw new Error('Запись итога не подтверждена');
			await job?.recordTotal?.(result.units);
		}

		writer.refresh();
		await verifyReports(false);
		current = await read();
		writer.checkFields(current);
		if (!hasTotal(current)) throw new Error('Итог изменился перед переходом');
		if (!finished) {
			allowNextStage = true;
			current = await writeThenRead({ stageId: nextStage });
			if (current.stageId !== nextStage || !hasTotal(current)) throw new Error('Переход не подтверждён');
		}
		return { stageId: current.stageId, units: result.units };
	}

	return async (id, uploaded, result, job) => {
		const key = String(id);
		if (active.has(key)) throw new Error('Публикация карточки уже выполняется');
		active.add(key);
		try { return await publish(id, uploaded, result, job); }
		finally { active.delete(key); }
	};
}
