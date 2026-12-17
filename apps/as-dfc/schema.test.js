import assert from 'node:assert/strict';
import test from 'node:test';
import { verifySchema } from './schema.js';
import { archiveField, documentField, sourceField } from './upload.js';
import { reportField, unitsField, nextStage } from './publish.js';

function portal() {
	const fields = {
		ufCrm233DfcStatus: { type:'enumeration', isMultiple:false, items:[10335,10337,10339,10341,10343,10345].map(ID => ({ ID })) },
		ufCrm233DfcProgress: { type:'string', isMultiple:false },
		ufCrm233DfcUpdated: { type:'datetime', isMultiple:false },
		ufCrm233DfcNextRetry: { type:'datetime', isMultiple:false },
		ufCrm233DfcIssue: { type:'string', isMultiple:false },
		ufCrm233ShiftIntakeState: { type: 'enumeration', isMultiple: false, items: [{ ID: '10323' }] },
		ufCrm233ShiftIntakeJournal: { type:'string', isMultiple:false },
		ufCrm233ShiftSubmissionId: { type: 'string', isMultiple: false },
		ufCrm233ShiftReportVersion: { type: 'integer', isMultiple: false },
		[unitsField]: { type: 'double', isMultiple: false }
	};
	for (const name of [archiveField, documentField, sourceField, reportField]) {
		fields[name] = { type: 'file', isMultiple: true };
	}
	const stages = ['DT1134_395:NEW', 'DT1134_395:UC_WXMD08', nextStage];
	return { fields, stages, async DoRequest(method, params) {
		if (method === 'crm.item.fields') {
			assert.equal(params.entityTypeId, 1134);
			return { result: { fields } };
		}
		assert.equal(method, 'crm.status.list');
		assert.equal(params.filter.ENTITY_ID, 'DYNAMIC_1134_STAGE_395');
		const stage = stages[params.start];
		return { result: stage ? [{ STATUS_ID: stage }] : [], next: params.start < 2 ? params.start + 1 : null };
	} };
}

test('схема полей и три стадии, включая следующую страницу REST', async () => {
	await verifySchema(portal());
});

test('диагностика указывает поле и фактическую множественность', async () => {
	const client = portal();
	client.fields[archiveField].isMultiple = false;
	await assert.rejects(verifySchema(client), new RegExp(archiveField + '.*file.*множественное.*file.*одиночное'));
});

test('отсутствие поля, готового статуса или второй стадии блокирует запуск', async () => {
	const client = portal();
	client.stages.pop();
	await assert.rejects(verifySchema(client), /UC_CCDW7E/);
	client.fields.ufCrm233ShiftIntakeState.items = [];
	await assert.rejects(verifySchema(client), /10323/);
	delete client.fields[documentField];
	await assert.rejects(verifySchema(client), new RegExp(documentField));
});

test('нет ручной стадии или одного из шести состояний обработки', async () => {
	const client = portal();
	client.stages.splice(1, 1);
	await assert.rejects(verifySchema(client), /UC_WXMD08/);
	client.fields.ufCrm233DfcStatus.items.splice(4, 1);
	await assert.rejects(verifySchema(client), /10343/);
});
