import { documentTypes, recognize } from './preview.js';

export const stages = { input: 'DT1290_465:UC_N7W4OI', review: 'DT1290_465:UC_T1OL9L' };
export const fields = {
	files: 'ufCrm303_1761030505791', received: 'ufCrm303_1761030189476',
	month: 'ufCrm303_1761029875', year: 'ufCrm303_1761030075',
	sender: 'ufCrm303_1761030263761', recipient: 'ufCrm303_1761030288517',
	description: 'ufCrm303_1761030315516', pages: 'ufCrm303_1761030333766',
	typeId: 'ufCrm303_1761030362', term: 'ufCrm303_1761042628772'
};
const empty = value => value == null || value === '' || (Array.isArray(value) && value.length === 0);
function isUnfilled(key, value) {
	if (key === fields.month || key === fields.year) {
		return empty(value) || value === 0 || value === '0';
	}
	return empty(value);
}
const sources = item => JSON.stringify([item.stageId, item.movedTime, item[fields.received],
	(item[fields.files] || []).map(file => String(file.id))]);

async function periodId(client, list, name) {
	const { result } = await client.DoRequest('lists.element.get', {
		IBLOCK_TYPE_ID: 'lists', IBLOCK_ID: list, FILTER: { NAME: name }, SELECT: ['ID', 'NAME']
	});
	const match = result.find(row => row.NAME === name);
	if (!match) throw new Error('В справочнике отсутствует период.');
	return match.ID;
}

export function createProcessor({ client, options, write = false, extract = recognize, getTypes = documentTypes }) {
	const active = new Map();
	const read = async id => (await client.DoRequest('crm.item.get', { entityTypeId: 1290, id })).result.item;
	async function processItem(id) {
		const item = await read(id);
		if (item.stageId !== stages.input) return { status: 'skipped-stage' };
		if (!item[fields.files]?.length || !item[fields.received]) return { status: 'missing-scan-or-date' };
		const types = await getTypes(client);
		const ai = await extract({ ...options, item, types });
		const date = item[fields.received].slice(0, 10);
		const proposed = { stageId: stages.review };
		for (const key of ['sender', 'recipient', 'description', 'pages', 'term']) {
			if (!empty(ai[key])) proposed[fields[key]] = ai[key];
		}
		if (types.some(t => t.id === ai.typeId)) proposed[fields.typeId] = [ai.typeId];
		if (isUnfilled(fields.month, item[fields.month])) proposed[fields.month] = await periodId(client, 93, date.slice(5, 7));
		if (isUnfilled(fields.year, item[fields.year])) proposed[fields.year] = await periodId(client, 95, date.slice(0, 4));
		const latest = await read(id);
		if (sources(item) !== sources(latest)) return { status: 'changed-during-processing' };
		for (const key of Object.keys(proposed)) {
			if (key !== 'stageId' && (!isUnfilled(key, item[key]) || !isUnfilled(key, latest[key]))) delete proposed[key];
		}
		if (!write) return { status: 'preview', fieldNames: Object.keys(proposed) };
		try {
			await client.DoRequest('crm.item.update', { entityTypeId: 1290, id, fields: proposed });
		} catch (error) {
			const check = await read(id);
			const matches = Object.entries(proposed).every(([key, value]) =>
				JSON.stringify([check[key]].flat().map(String)) === JSON.stringify([value].flat().map(String)));
			if (!matches) throw error;
		}
		return { status: 'updated' };
	}
	return id => {
		const key = String(id);
		if (!active.has(key)) active.set(key, processItem(key).finally(() => active.delete(key)));
		return active.get(key);
	};
}
