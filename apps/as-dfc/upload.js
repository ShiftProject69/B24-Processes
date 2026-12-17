import { atStage } from './diagnostics.js';
import { createHash } from 'node:crypto';
import { extname } from 'node:path/posix';
import { buffer } from 'node:stream/consumers';
import { files, verifiedFiles } from './verified-files.js';
import yauzl from 'yauzl';
import { isReady, nextStage, stageId } from './queue.js';
import { buildZipParts } from './zip-parts.js';

export const archiveField = 'ufCrm233_1796953933415';
export const journalField = 'ufCrm233ShiftIntakeJournal';
export const sourceField = 'ufCrm233_1743773060741';
export const documentField = 'ufCrm233_1776669602385';
const digest = data => createHash('sha256').update(data).digest('hex');

export function documentName({ path, position }) {
	const [, ...segments] = path.split('/');
	const name = segments.join(' — ').replace(/[<>:"\\|?*#]/g, '_');
	const extension = extname(segments.at(-1)).replace(/[<>:"\\|?*#]/g, '_');
	const suffix = ' [' + position + ']' + extension;
	const budget = 240 - Buffer.byteLength(suffix);
	if (budget <= 0) throw new Error('Слишком длинное расширение: ' + path);
	let stem = '';
	let size = 0;
	for (const letter of name.slice(0, name.length - extension.length)) {
		size += Buffer.byteLength(letter);
		if (size > budget) break;
		stem += letter;
	}
	return stem + suffix;
}

export class InvalidShiftJournal extends Error {}

export function sourceFiles(item) {
	const entries = files(item, sourceField);
	const raw = item[journalField];
	if (raw == null || raw === '') return entries;
	let receipts;
	try {
		receipts = JSON.parse(raw)?.receipts;
	} catch {
		throw new InvalidShiftJournal('Не удалось прочитать журнал SHIFT');
	}
	const pdf = receipts?.pdf;
	const validId = typeof pdf === 'string' ? /^[1-9]\d*$/.test(pdf) : Number.isSafeInteger(pdf) && pdf > 0;
	if (!validId || Object.keys(receipts).some(key => key !== 'pdf' && String(receipts[key]) === String(pdf))) {
		throw new InvalidShiftJournal('Не удалось определить ID анкеты SHIFT');
	}
	// The manager may replace client files. Only the service PDF has a reserved ID.
	return entries.filter(file => String(file.id) !== String(pdf));
}

export function sourceVersion(item) {
	// Order determines inventory positions. SHIFT metadata may be filled in later.
	return JSON.stringify(sourceFiles(item).map(file => String(file.id)));
}

export function createFileUploader({ client, readFile, zipField, partLimit, validateInventory, reconcileDelayMs = 1000 }) {
	if (!/^ufCrm233\w+$/.test(zipField || '') || [sourceField, documentField, 'ufCrm233_1796867043783'].includes(zipField)) {
		throw new Error('Для ZIP требуется отдельное файловое поле AS:DFC');
	}
	const active = new Map();

	async function upload(id, { version: expected, finished = false, progress, beforeUpload, assertCurrent } = {}) {
		const stage = finished ? nextStage : stageId;
		const target = { entityTypeId: 1134, id };
		const read = async () => (await client.DoRequest('crm.item.get', target)).result.item;
		const initial = await read();
		if (!isReady(initial, stage)) throw new Error('Карточка не готова к загрузке');
		const version = sourceVersion(initial);
		if (expected !== undefined && expected !== version) throw new Error('Отправка изменилась');
		const destinations = [zipField, documentField];
		function checkCard(item) {
			if (!isReady(item, stage) || sourceVersion(item) !== version) throw new Error('Стадия, статус или отправка изменились');
		}


		async function* attachments() {
			for (const [index, file] of sourceFiles(initial).entries()) {
				const attachment = await atStage('DOWNLOAD', () => readFile(file),
					{ scope:'source', position:index + 1, code:'DOWNLOAD_FAILED' });
				yield { ...attachment, id: file.id };
			}
		}
		const { parts, inventory } = await atStage('INVENTORY',
			() => buildZipParts(attachments(), partLimit, { planOnly: true }), { code:'INPUT_INVALID', review:true });
		if (!inventory.length) throw new Error('Пустая опись');
		validateInventory?.(inventory);
		await beforeUpload?.();
		const baseline = beforeUpload ? await read() : initial;
		checkCard(baseline);
		const { ensureFile, checkFields } = verifiedFiles({ client, readFile, destinations, initial:baseline,
			target, read, checkCard, reconcileDelayMs, assertCurrent });
		await progress?.inventory(inventory, parts);
		const fingerprint = digest(JSON.stringify([version, inventory])).slice(0, 16);
		const confirmed = [];
		// Re-read after preflight so only one outgoing ZIP is held while confirming the upload.
		let seen = 0;
		const hashes = new Map();
		async function onPart(part, rows) {
			for (const row of rows) {
				const expectedRow = inventory[seen++];
				if (!expectedRow || row.path !== expectedRow.path || row.part !== expectedRow.part ||
					row.sourceId !== expectedRow.sourceId || row.sha256 !== expectedRow.sha256 ||
					row.mailBody !== expectedRow.mailBody) throw new Error('Повторная опись расходится с исходной');
			}
			const name = 'DFC-' + id + '-' + fingerprint + '-' + part.name;
			const hash = digest(part.data);
			hashes.set(part.name, hash);
			const fileId = await atStage('UPLOAD_ZIP', () => ensureFile(zipField, name, part.data, hash, !finished),
				{ scope:'archive', position:confirmed.length + 1, code:'ZIP_NOT_CONFIRMED' });
			await progress?.uploaded(true, confirmed.length + 1, fileId);
			confirmed.push({ part: part.name, name, fileId });
		}
		const single = parts.length === 1 && parts[0].data;
		if (single) await onPart(parts[0], inventory);
		else await buildZipParts(attachments(), partLimit, { onPart });
		if (seen !== inventory.length) throw new Error('Неполная повторная опись');
		const current = await read();
		checkFields(current);
		const refs = new Map(files(current, zipField).map(file => [String(file.id), file]));
		let index = 0;
		for (const [indexPart, { part, fileId }] of confirmed.entries()) {
			const archived = single || (await atStage('READ_ZIP', () => readFile(refs.get(String(fileId))),
				{ scope:'archive', position:indexPart + 1, code:'DOWNLOAD_FAILED' })).data;
			if (!single && digest(archived) !== hashes.get(part)) throw new Error('Изменился подтверждённый ZIP');
			const zip = await yauzl.fromBufferPromise(archived);
			try {
				for await (const entry of zip.eachEntry()) {
					const row = inventory[index++];
					const data = await buffer(await zip.openReadStreamPromise(entry));
					if (row?.part !== part || row.path !== entry.fileName ||
						data.length !== row.size || digest(data) !== row.sha256) throw new Error('ZIP расходится с описью');
					row.fileId = await atStage('UPLOAD_DOCUMENT',
						() => ensureFile(documentField, documentName(row), data, row.sha256, !finished),
						{ scope:'document', position:row.position, code:'DOCUMENT_NOT_CONFIRMED' });
					await progress?.uploaded(false, row.position, row.fileId);
				}
			} finally {
				zip.close();
			}
		}
		if (index !== inventory.length) throw new Error('Неполная опись ZIP');
		checkFields(await read());
		return { cardId: id, version, parts: confirmed, inventory, verifyOnly: finished };
	}

	return (id, job) => {
		const key = String(id);
		if (!active.has(key)) active.set(key, upload(id, job).finally(() => active.delete(key)));
		return active.get(key);
	};
}
