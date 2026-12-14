import test from 'node:test';
import assert from 'node:assert/strict';
import { documentProgress, inventoryMetadata } from './progress.js';
import { classifyInventory, ruleVersions } from './classify.js';
import { invoice, invoiceDoc, answer } from './fixtures/classification.js';
import { buildZipParts } from './zip-parts.js';

test('опись не сохраняет имена, неизвестные суффиксы или байты одинаковых вложений', async () => {
	const { inventory, parts } = await buildZipParts([1, 2].map(id => ({ id, name: 'client.private', data: invoice })));
	const rows = inventoryMetadata(inventory, parts);
	assert.equal(rows.length, 2);
	assert.equal(rows[0].hash, rows[1].hash);
	assert.deepEqual(rows.map(row => [row.pos, row.source, row.part]), [[1,'1',1],[2,'2',1]]);
	assert.deepEqual(Object.keys(rows[0]), ['pos', 'source', 'hash', 'size', 'part', 'format']);
	assert.doesNotMatch(JSON.stringify(rows), /client|private/);
});

test('изменение контрольной суммы прерывает транзакцию до загрузки', async () => {
	const { inventory, parts } = await buildZipParts([{ id: 1, name: 'bill.pdf', data: invoice }]);
	const row = inventoryMetadata(inventory, parts)[0];
	const commands = [];
	const progress = documentProgress({ async query(sql) {
		commands.push(sql.split(' ')[0]);
		return { rows: [{ ...row, hash: '0'.repeat(64) }] };
	} }, 'job');
	await assert.rejects(progress.inventory(inventory, parts), /расходится/);
	assert.deepEqual(commands, ['BEGIN', 'SELECT', 'ROLLBACK']);
});

test('незавершённая запись диапазона откатывается вместе с числом страниц', async () => {
	const { inventory, parts } = await buildZipParts([{ id: 1, name: 'bill.pdf', data: invoice }]);
	const commands = [];
	const progress = documentProgress({ async query(sql) {
		commands.push(sql.split(' ')[0]);
		if (sql.startsWith('INSERT INTO as_dfc.classifications')) throw new Error('outage');
		return { rows: [{ ...inventoryMetadata(inventory, parts)[0], id:'doc' }], rowCount: 1 };
	} }, 'job');
	await progress.inventory(inventory, parts);
	await assert.rejects(progress.save({ position:1, from:1, to:3, model:'synthetic', ...ruleVersions }, []), /outage/);
	assert.deepEqual(commands.slice(-4), ['BEGIN','UPDATE','INSERT','ROLLBACK']);
});

test('только корректная классификация сохраняется, даже одинаковые файлы имеют разные позиции', async () => {
	const { inventory } = await buildZipParts([1,2].map(id => ({ id, name: 'bill.pdf', data: invoice })));
	const saved = [];
	const progress = { load: async () => null, save: async (range, pages) => saved.push({ range, pages }) };
	const run = docs => classifyInventory(inventory, async () => invoice, {
		model: 'test', progress, createResponse: async () => answer({ documents: docs, issues: [] })
	});
	assert.equal((await run([])).units, null);
	assert.equal(saved.length, 0);
	assert.equal((await run([invoiceDoc])).units, 4);
	assert.deepEqual(saved.map(({ range }) => range.position), [1,2]);
	assert.deepEqual(saved[0].pages.map(p => p.units), [2,0,0]);
	assert.doesNotMatch(JSON.stringify(saved), /bill.pdf|data:application/);
});
