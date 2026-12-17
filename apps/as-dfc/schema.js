import { manualStage, states } from './processing-status.js';
import { archiveField, documentField, journalField, sourceField } from './upload.js';
import { nextStage, reportField, unitsField } from './publish.js';
import { stageId, statusField } from './queue.js';

const expectedFields = [
	['ufCrm233DfcStatus', ['enumeration'], false],
	['ufCrm233DfcProgress', ['string'], false],
	['ufCrm233DfcUpdated', ['datetime'], false],
	['ufCrm233DfcNextRetry', ['datetime'], false],
	['ufCrm233DfcIssue', ['string'], false],
	[sourceField, ['file'], true],
	[journalField, ['string'], false],
	[archiveField, ['file'], true],
	[documentField, ['file'], true],
	[reportField, ['file'], true],
	[unitsField, ['integer', 'double'], false],
	[statusField, ['enumeration'], false],
	['ufCrm233ShiftSubmissionId', ['string'], false],
	['ufCrm233ShiftReportVersion', ['integer'], false]
];

function multiplicity(value) {
	if (value === true) return 'множественное';
	if (value === false) return 'одиночное';
	return 'множественность неизвестна';
}

export async function verifySchema(client) {
	const { result } = await client.DoRequest('crm.item.fields', { entityTypeId: 1134 });
	for (const [name, types, multiple] of expectedFields) {
		const field = result?.fields?.[name];
		if (!types.includes(field?.type) || field.isMultiple !== multiple) {
			const expected = types.join('/') + ', ' + multiplicity(multiple);
			const actual = field ? field.type + ', ' + multiplicity(field.isMultiple) : 'поле отсутствует';
			throw new Error(`AS:DFC ${name}: ожидается ${expected}, получено: ${actual}`);
		}
	}
	const statuses = result.fields[statusField].items;
	if (!Array.isArray(statuses) || !statuses.some(option => String(option.ID) === '10323')) {
		throw new Error(`AS:DFC ${statusField}: отсутствует статус готовности 10323`);
	}

	const options = result.fields.ufCrm233DfcStatus.items;
	for (const value of Object.values(states)) {
		if (!options?.some(option => Number(option.ID) === value)) {
			throw new Error('AS:DFC ufCrm233DfcStatus: отсутствует вариант ' + value);
		}
	}
	const missing = new Set([stageId, manualStage, nextStage]);
	let start = 0;
	do {
		const page = await client.DoRequest('crm.status.list', {
			filter: { ENTITY_ID: 'DYNAMIC_1134_STAGE_395' }, order: { ID: 'ASC' }, start
		});
		for (const stage of page.result) missing.delete(stage.STATUS_ID);
		start = page.next;
	} while (missing.size && start != null);
	if (missing.size) throw new Error('AS:DFC отсутствуют стадии: ' + [...missing].join(', '));
}
