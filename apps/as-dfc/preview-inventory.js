import { buildInventory } from './inventory.js';
import { localAttachments } from './local-attachments.js';

try {
	const files = process.argv.slice(2);
	if (!files.length) throw new Error('Укажите пути к локальным ZIP или отдельным документам.');
	console.log(JSON.stringify(await buildInventory(localAttachments(files)), null, 2));
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
