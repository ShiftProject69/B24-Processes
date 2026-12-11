import { createHash } from 'node:crypto';

import { openAIPilot } from './openai-pilot.js';

export async function pilotOptions(env) {
	const write = env.AS_DFC_WRITE === 'true';
	const defaultMode = write && env.AS_DFC_OPENAI_API_KEY?.trim() ? 'openai' : 'off';
	const mode = env.AS_DFC_CLASSIFICATION || defaultMode;
	if (mode === 'off') return { write };
	if (mode === 'openai' && write) return openAIPilot(env);
	if (mode !== 'fixture' || !write) {
		throw new Error('Режимы openai и fixture требуют AS_DFC_WRITE=true. Для обычной очереди укажите off.');
	}
	const { invoice, mixed, invoiceDoc, mixedDocs, answer } = await import('./fixtures/classification.js');
	const digest = data => createHash('sha256').update(data).digest('hex');
	const samples = new Map([[digest(invoice), [invoiceDoc]], [digest(mixed), mixedDocs]]);
	return {
		write,
		validateInventory(rows) {
			const hashes = new Set(rows.map(row => row.sha256));
			if (rows.length !== samples.size || hashes.size !== samples.size || [...hashes].some(hash => !samples.has(hash))) {
				throw new Error('Тестовый цикл принимает только комплект из двух синтетических PDF AS:DFC.');
			}
		},
		classification: {
			model: 'fixture',
			async createResponse(request) {
				const file = request.input[0].content.find(part => part.type === 'input_file');
				const documents = samples.get(digest(Buffer.from(file.file_data.split(',')[1], 'base64')));
				if (!documents) throw new Error('Неизвестный тестовый PDF AS:DFC.');
				return answer({ documents, issues: [] });
			}
		}
	};
}
