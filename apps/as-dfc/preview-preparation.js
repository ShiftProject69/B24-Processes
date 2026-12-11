import { buildInventory } from './inventory.js';
import { localAttachments } from './local-attachments.js';
import { prepareDocument } from './prepare.js';

try {
	const paths = process.argv.slice(2);
	if (!paths.length) throw new Error('Укажите пути к файлам для локальной подготовки');
	await buildInventory(localAttachments(paths), {
		async onDocument(row, data) {
			const { kind, originalPages, characters, calculatedPages } = await prepareDocument(row.path, data);
			console.log(JSON.stringify({ position: row.position, path: row.path, kind, originalPages,
				characters, calculatedPages }));
		}
	});
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
