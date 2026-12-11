import test from 'node:test';
import assert from 'node:assert/strict';
import { openAIPilot } from './openai-pilot.js';
import { pilotOptions } from './pilot-mode.js';

test('серверный пилот требует запись и отдельный ключ, посторонний файл до API не доходит', async () => {
	const env = { AS_DFC_CLASSIFICATION: 'openai', AS_DFC_WRITE: 'true', AS_DFC_OPENAI_API_KEY: 'test' };
	await assert.rejects(pilotOptions({ ...env, AS_DFC_WRITE: 'false' }));
	await assert.rejects(pilotOptions({ ...env, ADS_IDOC_OPENAI_API_KEY: 'test' }));
	const { classification } = await pilotOptions(env);
	assert.equal(classification.model, 'gpt-5.4-mini');
	const pilot = openAIPilot(env, () => assert.fail('unexpected external request'));
	assert.equal(pilot.includesAttachment(Buffer.from('client file')), false);
	assert.throws(() => pilot.validateInventory([]));
	await assert.rejects(pilot.classification.createResponse({ store: false, input: [{ content: [
		{ type: 'input_text' }, { type: 'input_file', file_data: 'data:application/pdf;base64,YQ==' }
	] }] }), /тестовый комплект/);
});

test('три серверные настройки включают OpenAI, явный off сохраняет файловый режим', async () => {
	const env = { AS_DFC_WRITE: 'true', AS_DFC_OPENAI_API_KEY: 'test', AS_DFC_WEBHOOK_SECRET: 'hook' };
	assert.equal((await pilotOptions(env)).classification.model, 'gpt-5.4-mini');
	assert.deepEqual(await pilotOptions({ ...env, AS_DFC_CLASSIFICATION: 'off' }), { write: true });
	assert.deepEqual(await pilotOptions({ ...env, AS_DFC_WRITE: 'false' }), { write: false });
});
