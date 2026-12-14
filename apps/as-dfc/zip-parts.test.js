import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { buffer } from 'node:stream/consumers';
import yauzl from 'yauzl';
import { buildInventory } from './inventory.js';
import { buildZipParts, zipPartLimit } from './zip-parts.js';

async function readPart(data) {
	const zip = await yauzl.fromBufferPromise(data);
	const rows = [];
	try {
		for await (const entry of zip.eachEntry()) {
			const bytes = await buffer(await zip.openReadStreamPromise(entry));
			rows.push({ path: entry.fileName, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
		}
	} finally {
		zip.close();
	}
	return rows;
}

test('самостоятельные части в точности воспроизводят опись вложенного ZIP', async () => {
	const data = await readFile(new URL('./fixtures/documents.zip', import.meta.url));
	const input = [{ id: 21, name: 'Документы.zip', data }];
	const expected = await buildInventory(input);
	const { inventory, parts } = await buildZipParts(input, 1000);
	assert.ok(parts.length > 1);
	const actual = [];
	for (const part of parts) {
		assert.ok(part.data.length <= 1000);
		const rows = await readPart(part.data);
		assert.deepEqual(inventory.filter(row => row.part === part.name).map(row => row.path), rows.map(row => row.path));
		actual.push(...rows);
	}
	assert.deepEqual(actual, expected.map(({ path, size, sha256 }) => ({ path, size, sha256 })));
	assert.deepEqual((await buildZipParts(input, 1000)).parts, parts);
});

test('готовый ZIP ровно 75 МБ и следующий целый документ в новой части', async () => {
	const input = [{ id: 1, name: 'a.bin', data: Buffer.alloc(0) }];
	const overhead = (await buildZipParts(input)).parts[0].data.length;
	input[0].data = Buffer.alloc(75_000_000 - overhead, 1);
	input.push({ id: 2, name: 'b.txt', data: Buffer.from('b') });
	const { parts } = await buildZipParts(input);
	assert.equal(zipPartLimit, 75_000_000);
	assert.equal(parts.length, 2);
	assert.equal(parts[0].data.length, zipPartLimit);
	for (const [i, part] of parts.entries()) {
		const [row] = await readPart(part.data);
		assert.equal(row.sha256, createHash('sha256').update(input[i].data).digest('hex'));
	}
});

test('большой документ проходит целиком после сжатия либо выдаётся его путь', async () => {
	const file = { id: 1, name: 'doc.txt', data: Buffer.alloc(2000, 65) };
	const { parts } = await buildZipParts([file], 300);
	assert.ok(parts[0].data.length <= 300);
	assert.equal((await readPart(parts[0].data))[0].size, 2000);
	await assert.rejects(buildZipParts([{ ...file, data: randomBytes(2000) }], 300), /0001\/doc.txt/);
	assert.deepEqual((await buildZipParts([])).parts, []);
});

test('RAR и сжатый TAR со вложенным 7z передают все позиции в самостоятельный ZIP', async () => {
	const input = await Promise.all(['sample.rar', 'nested.tar.gz'].map(async (name, i) => ({
		id: i + 1, name, data: await readFile(new URL('./fixtures/' + name, import.meta.url))
	})));
	const { parts, inventory } = await buildZipParts(input);
	assert.equal(parts.length, 1);
	const output = await readPart(parts[0].data);
	assert.equal(output.length, 3);
	assert.deepEqual(output, inventory.map(({ path, size, sha256 }) => ({ path, size, sha256 })));
});

test('при последовательной выдаче части не накапливаются, ошибка останавливает сборку', async () => {
	const input = [1,2,3].map(id => ({ id, name:'a.txt', data:Buffer.alloc(100, id) }));
	const plan = await buildZipParts(input, 250, { planOnly:true });
	assert.equal(plan.parts.length, 3);
	assert.ok(plan.parts.every(part => !('data' in part)));
	const names = [];
	const result = await buildZipParts(input, 250, { async onPart(part, rows) {
		assert.equal(rows.length, 1);
		assert.deepEqual(await readPart(part.data), rows.map(({ path, size, sha256 }) => ({ path, size, sha256 })));
		names.push(part.name);
	} });
	assert.deepEqual(result, plan);
	assert.deepEqual(names, plan.parts.map(p => p.name));
	let calls = 0;
	await assert.rejects(buildZipParts(input, 250, { onPart() { calls++; throw new Error('stop'); } }), /stop/);
	assert.equal(calls, 1);
});
