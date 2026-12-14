import yazl from 'yazl';
import { buildInventory } from './inventory.js';

export const zipPartLimit = 75_000_000;
// Classic ZIP with no comments, extras or data descriptors (yazl.addBuffer).
const endRecord = 22;
const entryHeaders = 30 + 46;

async function encode(documents, compress, size, limit) {
	const zip = new yazl.ZipFile();
	for (const { row, data } of documents) {
		zip.addBuffer(data, row.path, {
			compress, forceDosTimestamp: true, mtime: new Date(2000, 0, 1)
		});
	}
	zip.end();
	// Stored entries have an exact size. Avoid an intermediate Blob and a second full copy.
	const output = compress ? null : Buffer.alloc(size);
	const chunks = [];
	let offset = 0;
	for await (const chunk of zip.outputStream) {
		offset += chunk.length;
		if (offset > limit) throw new Error('Готовый ZIP превышает ' + limit + ' байт: ' + documents[0].row.path);
		if (compress) chunks.push(chunk);
		else output.set(chunk, offset - chunk.length);
	}
	if (output && offset !== size) throw new Error('Расходится размер ZIP');
	return output ?? Buffer.concat(chunks, offset);
}

export async function buildZipParts(attachments, limit = zipPartLimit, { planOnly = false, onPart } = {}) {
	if (!Number.isSafeInteger(limit) || limit < endRecord || limit > zipPartLimit) {
		throw new RangeError('Недопустимый предел размера ZIP');
	}
	if (planOnly && onPart) throw new Error('Для загрузки требуется сборка ZIP');
	const parts = [];
	let documents = [];
	let size = endRecord;

	async function finish(last = false) {
		const compress = size > limit;
		if (!documents.length) return;
		// Keep a single final ZIP for the common case. Otherwise preflight tests only oversize documents.
		const single = planOnly && last && !parts.length;
		const data = !planOnly || compress || single ? await encode(documents, compress, size, limit) : null;
		const name = 'Accounting-documents-part-' + String(parts.length + 1).padStart(3, '0') + '.zip';
		for (const { row } of documents) row.part = name;
		if (onPart) await onPart({ name, data }, documents.map(({ row }) => row));
		parts.push((planOnly && !single) || onPart ? { name } : { name, data });
		documents = [];
		size = endRecord;
	}

	const inventory = await buildInventory(attachments, {
		async onDocument(row, data) {
			if (Buffer.byteLength(row.path) > 65535) throw new Error('Слишком длинный путь ZIP');
			const entrySize = data.length + entryHeaders + 2 * Buffer.byteLength(row.path);
			if (size + entrySize > limit) await finish();
			documents.push({ row, data: planOnly && parts.length && endRecord + entrySize <= limit ? null : data });
			size += entrySize;
		}
	});
	await finish(true);
	return { inventory, parts };
}
