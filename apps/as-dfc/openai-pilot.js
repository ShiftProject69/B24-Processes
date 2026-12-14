export function openAIPilot(env, fetchClient = fetch) {
	const key = env.AS_DFC_OPENAI_API_KEY?.trim();
	if (!key || key === env.ADS_IDOC_OPENAI_API_KEY || key === env.OPENAI_API_KEY) {
		throw new Error('Требуется отдельный AS_DFC_OPENAI_API_KEY проекта AS:DFC.');
	}
	return {
		write: true,
		classification: {
			model: env.AS_DFC_OPENAI_MODEL || 'gpt-5.4-mini',
			async createResponse(request) {
				const content = request.input[0].content;
				const data = content[1]?.file_data;
				const prefix = 'data:application/pdf;base64,';
				const text = content[1]?.type === 'input_text' && typeof content[1].text === 'string' && content[1].text.trim().length > 0;
				const pdf = content[1]?.type === 'input_file' && typeof data === 'string' &&
					data.startsWith(prefix) && data.length > prefix.length;
				const images = content.length > 1 && content.slice(1).every(part => part.type === 'input_image' &&
					typeof part.image_url === 'string' && /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]/.test(part.image_url) &&
					!('file_id' in part));
				if (request.store !== false || request.input.length !== 1 ||
					content[0].type !== 'input_text' || !(images || (content.length === 2 && (text || pdf)))) {
					throw new Error('Некорректный файловый запрос AS:DFC.');
				}
				const response = await fetchClient('https://api.openai.com/v1/responses', {
					method: 'POST', redirect: 'error', signal: AbortSignal.timeout(300_000),
					headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
					body: JSON.stringify(request)
				});
				if (!response.ok) throw Object.assign(new Error('OpenAI Responses API: HTTP ' + response.status), { status:response.status });
				return response.json();
			}
		}
	};
}
