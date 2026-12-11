import test from 'node:test';
import assert from 'node:assert/strict';
import { openAIPilot } from './openai-pilot.js';
import { classifyPackage } from './classify.js';
import { invoice, invoiceDoc, answer } from './fixtures/classification.js';
import { pilotOptions } from './pilot-mode.js';

test('серверный режим требует запись и отдельный ключ, запрос без PDF отклоняется', async () => {
	const env = { AS_DFC_CLASSIFICATION: 'openai', AS_DFC_WRITE: 'true', AS_DFC_OPENAI_API_KEY: 'test' };
	await assert.rejects(pilotOptions({ ...env, AS_DFC_WRITE: 'false' }));
	await assert.rejects(pilotOptions({ ...env, ADS_IDOC_OPENAI_API_KEY: 'test' }));
	const { classification } = await pilotOptions(env);
	assert.equal(classification.model, 'gpt-5.4-mini');
	const pilot = openAIPilot(env, () => assert.fail('unexpected external request'));
	await assert.rejects(pilot.classification.createResponse({ store: false, input: [{ content: [
		{ type: 'input_text' }, { type: 'input_file', file_data: 'data:application/pdf;base64,' }
	] }] }), /Некорректный файловый запрос/);
});

test('три серверные настройки включают OpenAI, явный off сохраняет файловый режим', async () => {
	const env = { AS_DFC_WRITE: 'true', AS_DFC_OPENAI_API_KEY: 'test', AS_DFC_WEBHOOK_SECRET: 'hook' };
	assert.equal((await pilotOptions(env)).classification.model, 'gpt-5.4-mini');
	assert.deepEqual(await pilotOptions({ ...env, AS_DFC_CLASSIFICATION: 'off' }), { write: true });
	assert.deepEqual(await pilotOptions({ ...env, AS_DFC_WRITE: 'false' }), { write: false });
});

test('OpenAI получает каждый PDF входной описи, включая Accounting report, в наборах из одного и шести', async () => {
	for (const count of [1, 6]) {
		const attachments = Array.from({ length: count }, (_, i) => ({
			id: i + 1, name: i === count - 1 ? 'Accounting-report.pdf' : 'file-' + i + '.pdf',
			data: Buffer.concat([invoice, Buffer.from('\n% sample ' + i + '\n')])
		}));
		const received = [];
		const options = openAIPilot({ AS_DFC_OPENAI_API_KEY: 'test' }, async (url, init) => {
			const request = JSON.parse(init.body);
			received.push(Buffer.from(request.input[0].content[1].file_data.split(',')[1], 'base64'));
			return Response.json(answer({ documents: [invoiceDoc], issues: [] }));
		});
		const result = await classifyPackage(attachments, options.classification);
		assert.deepEqual(received, attachments.map(a => a.data));
		assert.equal(result.units, count * 2);
	}
});
