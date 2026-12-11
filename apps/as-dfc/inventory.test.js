import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { buildInventory } from './inventory.js';

const zip = await readFile(new URL('./fixtures/documents.zip', import.meta.url));
const archive = { id: 21, name: 'Документы.zip', data: zip };
const sha = text => createHash('sha256').update(text).digest('hex');

test('вложенный ZIP: все пути, размеры в байтах и SHA-256 исходных документов', async () => {
	const rows = await buildInventory([archive, { id: 22, name: 'Отчёт.txt', data: Buffer.from('Koszt\n') }]);
	assert.deepEqual(rows.map(r => [r.position, r.sourceId, r.path, r.size, r.sha256]), [
		[1, 21, '0001/Документы.zip/Декабрь/Вложения.zip/Доходы/счёт.txt', 10, sha('Przychód\n')],
		[2, 21, '0001/Документы.zip/Декабрь/Вложения.zip/Расходы/счёт.txt', 6, sha('Koszt\n')],
		[3, 21, '0001/Документы.zip/Декабрь/Договор.docx', 731, '6ee47ee6f05c0d98a12acd0662a0a85ae9e443ddb2a3fe708eefd05f9aab22d9'],
		[4, 21, '0001/Документы.zip/Отчёт.txt', 6, sha('Koszt\n')],
		[5, 22, '0002/Отчёт.txt', 6, sha('Koszt\n')]
	]);
});

test('прервать весь комплект при повреждении архива или превышении лимита', async () => {
	await assert.rejects(buildInventory([{ ...archive, data: zip.subarray(0, 100) }]), /Документы.zip/);
	await assert.rejects(buildInventory([archive], { maxDepth: 1 }), /глубин/i);
	await assert.rejects(buildInventory([archive], { maxBytes: 100 }), /байт/i);
	await assert.rejects(buildInventory([archive], { maxEntries: 1 }), /запис/i);
});

test('несовпадение CRC у вложенного файла отклоняет весь результат', async () => {
	const damaged = Buffer.from(zip);
	const central = damaged.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
	damaged[central + 16] ^= 1;
	await assert.rejects(buildInventory([{ ...archive, data: damaged }]), /Ошибка CRC/);
});
