import { buffer } from 'node:stream/consumers';
import yazl from 'yazl';
import { buildInventory } from './inventory.js';

export const zipPartLimit = 75_000_000;
// Classic ZIP with no comments, extras or data descriptors (yazl.addBuffer).
const endRecord = 22;
const entryHeaders = 30 + 46;

async function encode(documents, compress) {
	const zip = new yazl.ZipFile();
	for (const { row, data } of documents) {
		zip.addBuffer(data, row.path, {
			compress, forceDosTimestamp: true, mtime: new Date(2000, 0, 1)
		});
	}
	zip.end();
	return buffer(zip.outputStream);
}

export async function buildZipParts(attachments, limit = zipPartLimit) {
	if (!Number.isSafeInteger(limit) || limit < endRecord || limit > zipPartLimit) {
		throw new RangeError('Недопустимый предел размера ZIP');
	}
	const parts = [];
	let documents = [];
	let size = endRecord;

	async function finish(compress = false) {
		if (!documents.length) return;
		const data = await encode(documents, compress);
		if (data.length > limit) {
			throw new Error('Готовый ZIP превышает ' + limit + ' байт: ' + documents[0].row.path);
		}
		const name = 'Accounting-documents-part-' + String(parts.length + 1).padStart(3, '0') + '.zip';
		for (const { row } of documents) row.part = name;
		parts.push({ name, data });
		documents = [];
		size = endRecord;
	}

	const inventory = await buildInventory(attachments, {
		async onDocument(row, data) {
			const entrySize = data.length + entryHeaders + 2 * Buffer.byteLength(row.path);
			if (size + entrySize > limit) await finish();
			documents.push({ row, data });
			size += entrySize;
			if (size > limit) await finish(true);
		}
	});
	await finish();
	return { inventory, parts };
}
