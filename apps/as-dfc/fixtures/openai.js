import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

dotenv.config({ path: fileURLToPath(new URL('../../../.env', import.meta.url)) });
const key = process.env.AS_DFC_OPENAI_API_KEY?.trim();
if (!key || key === process.env.ADS_IDOC_OPENAI_API_KEY || key === process.env.OPENAI_API_KEY) {
	throw new Error('В .env требуется отдельный AS_DFC_OPENAI_API_KEY проекта AS:DFC.');
}
export const fixtures = [
	{ name: 'invoice-eur.pdf', hash: '4bcae0cb13692f6af209d063259fcb59a90e52fa1135d75d544c29e54cbfc295', units: 2 },
	{ name: 'mixed-documents.pdf', hash: '3a032e20478007b13fabf2ea9a24f0c8f08949a4fb5d1244aeea6cc92373c241', units: 7 }
];
export const attachments = [];
for (const { name, hash } of fixtures) {
	const data = await readFile(new URL('./' + name, import.meta.url));
	assert.equal(createHash('sha256').update(data).digest('hex'), hash, 'Изменился тестовый PDF: ' + name);
	attachments.push({ id: attachments.length + 1, name, data });
}

export const fixtureOpenAI = {
	model: process.env.AS_DFC_OPENAI_MODEL || 'gpt-5.4-mini',
	async createResponse(request) {
		const encoded = request.input[0].content[1].file_data;
		assert.ok(attachments.some(file => encoded === 'data:application/pdf;base64,' + file.data.toString('base64')));
		assert.equal(request.store, false);
		const response = await fetch('https://api.openai.com/v1/responses', {
			method: 'POST', redirect: 'error', signal: AbortSignal.timeout(120_000),
			headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
			body: JSON.stringify(request)
		});
		if (!response.ok) throw new Error('OpenAI Responses API: HTTP ' + response.status);
		const body = await response.json();
		console.log('OpenAI usage:', JSON.stringify({ model: body.model, tier: body.service_tier, usage: body.usage }));
		return body;
	}
};
