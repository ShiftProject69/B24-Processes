import { createHash } from 'node:crypto';

// Five synthetic PDFs from the 75 MB portal acceptance set.
const pdfHashes = new Set([
	'a70549a271b98afe68c033170d93614081aec4df254d611c106f387194998466',
	'a19b7052a1311ff5749b083039792958a2577b583711b4bd4ab357117e8b14cb',
	'71ea073a9d3dd4d8e718236f4025d3c3ce3ac8d3273df153d8ad0aa47df90107',
	'bb9edab9c49181f9e2f746f289b9327d40880f45feb627b9e5526176014cad76',
	'8bb2054cca4265aac15007e8fad44037dbbd504c7618a3a34660ad57ee1e95c5'
]);

function includesAttachment(data) {
	return pdfHashes.has(createHash('sha256').update(data).digest('hex'));
}

export function openAIPilot(env, fetchClient = fetch) {
	const key = env.AS_DFC_OPENAI_API_KEY?.trim();
	if (!key || key === env.ADS_IDOC_OPENAI_API_KEY || key === env.OPENAI_API_KEY) {
		throw new Error('Требуется отдельный AS_DFC_OPENAI_API_KEY проекта AS:DFC.');
	}
	return {
		write: true,
		includesAttachment,
		validateInventory(rows) {
			const hashes = new Set(rows.map(row => row.sha256));
			if (rows.length !== pdfHashes.size || hashes.size !== pdfHashes.size || [...hashes].some(h => !pdfHashes.has(h))) {
				throw new Error('Для пилота нужен полный комплект из пяти синтетических PDF.');
			}
		},
		classification: {
			model: env.AS_DFC_OPENAI_MODEL || 'gpt-5.4-mini',
			async createResponse(request) {
				const content = request.input[0].content;
				const data = content[1]?.file_data;
				const prefix = 'data:application/pdf;base64,';
				if (request.store !== false || request.input.length !== 1 || content.length !== 2 ||
					content[0].type !== 'input_text' || content[1].type !== 'input_file' ||
					!data?.startsWith(prefix) || !includesAttachment(Buffer.from(data.slice(prefix.length), 'base64'))) {
					throw new Error('Файл не входит в тестовый комплект AS:DFC.');
				}
				const response = await fetchClient('https://api.openai.com/v1/responses', {
					method: 'POST', redirect: 'error', signal: AbortSignal.timeout(300_000),
					headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
					body: JSON.stringify(request)
				});
				if (!response.ok) throw new Error('OpenAI Responses API: HTTP ' + response.status);
				return response.json();
			}
		}
	};
}
