import { isReady } from './queue.js';
import { archiveField, documentField, sourceField, sourceVersion } from './upload.js';
import { reportField, unitsField } from './publish.js';
import { files } from './verified-files.js';
import { ReviewRequired } from './diagnostics.js';
import { states } from './processing-status.js';

const outputFields = [archiveField, documentField, reportField];
const empty = value => value === '' || value === null;

export function hasOutputs(item) {
	return outputFields.some(key => files(item, key).length > 0) || !empty(item[unitsField]);
}

export function sameCard(item, id) {
	return Number(item?.id) === id && Number(item.categoryId) === 395;
}

export async function confirmManual(item, save, report) {
	// Stop the worker before acknowledging the manager. Keep the original error on a server-initiated stop.
	await save.pause();
	if (Number(item.ufCrm233DfcStatus) !== states.review || item.ufCrm233DfcNextRetry) {
		const confirmed = await report({
			state:'review', manual:true, progress:'Обработка остановлена менеджером',
			issue:'Проверьте комплект. Для полного пересчёта верните карточку на автоматическую обработку.'
		});
		if (!confirmed) return;
	}
	await save.reviewSent();
}

// Only AS:DFC writes these four fields. Source files and the manual count never enter the payload.
export async function clearOutputs({ client, id, version, save }) {
	const target = { entityTypeId:1134, id };
	async function inspect() {
		const { result:{ item } } = await client.DoRequest('crm.item.get', target);
		if (!sameCard(item, id) || !isReady(item) || sourceVersion(item) !== version ||
			!files(item, sourceField).length) throw new Error('Изменилась карточка при очистке');
		const inputs = new Set(files(item, sourceField).map(f => String(f.id)));
		if (!Object.hasOwn(item, unitsField)) throw new Error('Отсутствует поле итога ИИ');
		for (const field of outputFields) {
			if (files(item, field).some(f => inputs.has(String(f.id)))) {
				throw new ReviewRequired('В выходном поле есть файл из первичного пакета');
			}
		}
		return item;
	}
	const present = (item, key) => key === unitsField ? !empty(item[key]) : files(item, key).length > 0;
	let current = await inspect();
	for (const key of [unitsField, reportField, archiveField, documentField]) {
		if (!present(current, key)) continue;
		await save.assertCurrent();
		let failure;
		try {
			await client.DoRequest('crm.item.update', { ...target, fields:{ [key]:key === unitsField ? '' : [] } });
		} catch (error) {
			failure = error;
		}
		current = await inspect();
		if (present(current, key)) throw failure ?? new Error('Очистка не подтверждена');
	}
	if (hasOutputs(current)) throw new ReviewRequired('Поля изменились при очистке');
	await save.cleared();
}
