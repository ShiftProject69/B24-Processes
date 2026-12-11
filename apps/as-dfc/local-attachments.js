import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { inventoryByteLimit } from './inventory.js';

export async function* localAttachments(files) {
	for (const [index, path] of files.entries()) {
		const file = await open(path, 'r');
		try {
			const stat = await file.stat();
			if (!stat.isFile() || stat.size > inventoryByteLimit) throw new Error('Ожидается файл до 256 МиБ: ' + path);
			yield { id: index + 1, name: basename(path), data: await file.readFile() };
		} finally {
			await file.close();
		}
	}
}
