import { mkdir, open, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { localAttachments } from './local-attachments.js';
import { buildZipParts } from './zip-parts.js';

async function exportParts(directory, parts) {
	await mkdir(directory, { mode: 0o700 }); // A fresh directory keeps existing exports intact.
	const written = [];
	try {
		for (const { name, data } of parts) {
			const path = join(directory, name);
			const file = await open(path, 'wx', 0o600);
			written.push(path);
			try {
				await file.writeFile(data);
			} finally {
				await file.close();
			}
		}
	} catch (error) {
		for (const path of written) await unlink(path);
		await rmdir(directory);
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
	const { parts, inventory } = await buildZipParts(localAttachments(files));
	if (directory) await exportParts(directory, parts);
	console.log(JSON.stringify({ parts: parts.map(({ name, data }) => ({ name, size: data.length })), inventory }, null, 2));
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
