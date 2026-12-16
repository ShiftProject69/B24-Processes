import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export function files(item, field) {
	if (!Object.hasOwn(item, field)) throw new Error('Отсутствует поле: ' + field);
	const values = item[field] || [];
	if (!Array.isArray(values) || values.some(file => !file?.id)) throw new Error('Некорректное файловое поле: ' + field);
	return values;
}

export function verifiedFiles({ client, readFile, destinations, initial, target, read, checkCard, reconcileDelayMs, assertCurrent }) {
	const saved = new Map(destinations.map(field => [field, files(initial, field)]));
	const signatures = new Map();

	function checkFields(item, addingTo) {
		checkCard(item);
		let added;
		for (const field of destinations) {
			const previous = new Set(saved.get(field).map(file => String(file.id)));
			const current = files(item, field);
			const extra = current.filter(file => !previous.delete(String(file.id)));
			if (previous.size || extra.length > (field === addingTo ? 1 : 0)) {
				throw new Error('Состав поля изменился: ' + field);
			}
			if (field === addingTo) [added] = extra;
		}
		return added;
	}
	async function signature(file) {
		const key = String(file.id);
		if (!signatures.has(key)) {
			const { name, data } = await readFile(file);
			signatures.set(key, { name, sha256: createHash('sha256').update(data).digest('hex') });
		}
		return signatures.get(key);
	}
	async function ensureFile(field, name, data, sha256, allowAdd = true) {
		const previous = saved.get(field);
		let match;
		for (const file of previous) {
			const known = await signature(file);
			if (known.name !== name) continue;
			if (match || known.sha256 !== sha256) throw new Error('Конфликт файла: ' + name);
			match = file;
		}
		checkFields(await read());
		if (match) return match.id;
		if (!allowAdd) throw new Error('Отсутствует подтверждённый файл: ' + name);

		const values = previous.map(file => ({ id: file.id }));
		values.push([name, data.toString('base64')]);
		await assertCurrent?.();
		let writeError;
		try {
			await client.DoRequest('crm.item.update', { ...target, fields: { [field]: values } });
		} catch (error) {
			writeError = error;
			await delay(reconcileDelayMs);
		}
		const latest = await read();
		const added = checkFields(latest, field);
		if (!added) throw writeError ?? new Error('Запись не подтверждена: ' + name);
		const actual = await signature(added);
		if (actual.name !== name || actual.sha256 !== sha256) throw new Error('Конфликт после загрузки: ' + name);
		saved.set(field, files(latest, field));
		return added.id;
	}
	return { ensureFile, checkFields, refresh: () => signatures.clear() };
}
