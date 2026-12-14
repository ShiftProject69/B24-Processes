import { gunzipSync } from 'node:zlib';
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
	await assert.rejects(buildInventory([archive], { maxInputBytes: 100 }), /байт/i);
	await assert.rejects(buildInventory([archive], { maxEntries: 1 }), /запис/i);
});

test('несовпадение CRC у вложенного файла отклоняет весь результат', async () => {
	const damaged = Buffer.from(zip);
	const central = damaged.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
	damaged[central + 16] ^= 1;
	await assert.rejects(buildInventory([{ ...archive, data: damaged }]), /Ошибка CRC/);
});

for (const ext of ['rar', '7z']) {
	test('распаковка ' + ext + ' в памяти по сигнатуре', async () => {
		const data = await readFile(new URL('./fixtures/sample.' + ext, import.meta.url));
		const name = 'incoming.bin';
		const [row] = await buildInventory([{ id: 1, name, data }]);
		assert.equal(row.path, '0001/incoming.bin/folder/report.txt');
		assert.equal(row.size, 4);
		assert.equal(row.sha256, sha('DFC\n'));
		await assert.rejects(buildInventory([{ id: 1, name, data }], { maxExtractedBytes: 3 }), /байт/);
		await assert.rejects(buildInventory([{ id: 1, name, data: data.subarray(0, 14) }]), /incoming.bin/);
	});
}

for (const ext of ['tar', 'tar.gz', 'tar.bz2', 'tar.xz']) {
	test('архив ' + ext + ': вложенный 7z, Unicode, общие лимиты описи', async () => {
		const plain = ext === 'tar';
		const data = await readFile(new URL('./fixtures/nested.' + (plain ? 'tar.gz' : ext), import.meta.url));
		const file = { id: 24, name: 'docs.' + ext, data: plain ? gunzipSync(data) : data };
		const rows = await buildInventory([file]);
		const prefix = '0001/' + file.name + '/';
		assert.deepEqual(rows.map(row => [row.path, row.sha256]), [
			[prefix + 'Доходы/inner.7z/folder/report.txt', sha('DFC\n')],
			[prefix + 'Расходы/report.txt', sha('DFC\n')]
		]);
		await assert.rejects(buildInventory([file], { maxDepth: 1 }), /глубин/i);
		await assert.rejects(buildInventory([file], { maxEntries: 2 }), /записей/);
	});
}

test('TAR.GZ с неверной контрольной суммой блокирует опись', async () => {
	const data = await readFile(new URL('./fixtures/nested.tar.gz', import.meta.url));
	data[data.length - 8] ^= 1;
	await assert.rejects(buildInventory([{ id: 25, name: 'bad.tgz', data }]), /bad.tgz/);
});

test('запароленное вложение останавливает комплект с именем архива', async () => {
	const data = await readFile(new URL('./fixtures/locked.zip', import.meta.url));
	await assert.rejects(buildInventory([{ id: 26, name: 'locked.zip', data }]), /locked.zip.*Зашифрованная/);
});

test('вход и распаковка имеют независимые накопительные лимиты', async () => {
	const data = await readFile(new URL('./fixtures/sample.7z', import.meta.url));
	const input = [1, 2].map(id => ({ id, name:'a.7z', data }));
	const limits = { maxInputBytes: 2 * data.length, maxExtractedBytes: 8 };
	assert.equal((await buildInventory(input, limits)).length, 2);
	await assert.rejects(buildInventory(input, { ...limits, maxInputBytes: limits.maxInputBytes - 1 }), /входных байтов/);
	await assert.rejects(buildInventory(input, { ...limits, maxExtractedBytes: 7 }), /лимит байтов/);
});
