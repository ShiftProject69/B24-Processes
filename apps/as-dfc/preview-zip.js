import { mkdir, open, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { localAttachments } from './local-attachments.js';
import { buildZipParts } from './zip-parts.js';

async function preview(directory, files) {
	if (directory) await mkdir(directory, { mode: 0o700 }); // A fresh directory keeps existing exports intact.
	const written = [];
	try {
		const parts = [];
		async function onPart({ name, data }) {
			parts.push({ name, size: data.length });
			if (!directory) return;
			const path = join(directory, name);
			const file = await open(path, 'wx', 0o600);
			written.push(path);
			try {
				await file.writeFile(data);
			} finally {
				await file.close();
			}
		}
		const { inventory } = await buildZipParts(localAttachments(files), undefined, { onPart });
		return { inventory, parts };
	} catch (error) {
		for (const path of written) await unlink(path);
		if (directory) await rmdir(directory);
		throw error;
	}
}

try {
	const files = process.argv.slice(2);
	let directory;
	if (files[0] === '--out') {
		files.shift();
		directory = files.shift();
	}
	if (!files.length) throw new Error('Укажите [--out новая-папка] и пути к входным файлам.');
	console.log(JSON.stringify(await preview(directory, files), null, 2));
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
