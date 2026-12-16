// Only application-owned labels cross the storage boundary. Never persist an
// exception message: it may contain a filename, document text or a signed URL.
const details = new WeakMap();

export class ReviewRequired extends Error {}

export function failureInfo(error) {
	const visited = new Set();
	for (let cause = error; cause && !visited.has(cause); cause = cause.cause) {
		if (details.has(cause)) return details.get(cause);
		visited.add(cause);
	}
}

export async function atStage(stage, work, { scope, position, code, review = false } = {}) {
	try {
		return await work();
	} catch (error) {
		const existing = failureInfo(error);
		if (existing) throw error;
		const status = error?.status;
		const timeout = error?.name === 'TimeoutError' || error?.cause?.code === 'ETIMEDOUT';
		if (error instanceof ReviewRequired) {
			code = stage === 'RESET' ? 'OUTPUT_CONFLICT' : 'REVIEW_REQUIRED';
			review = true;
		} else if (timeout || status === 408 || status === 429 || status >= 500) {
			code = timeout || status === 408 ? 'TIMEOUT' : status === 429 ? 'RATE_LIMIT' : 'SERVICE_UNAVAILABLE';
			review = false;
		} else if (status === 401 || status === 403) {
			code = 'ACCESS_DENIED';
			review = true;
		}
		if (stage === 'OPENAI' && [400, 413, 422].includes(status)) {
			code = 'OPENAI_REJECTED';
			review = true;
		}
		const wrapped = error instanceof Error ? error : new Error('Ошибка обработки', { cause: error });
		details.set(wrapped, { stage, scope, position, code: code ?? 'PROCESSING_FAILED', review });
		throw wrapped;
	}
}
