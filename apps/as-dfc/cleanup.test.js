import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { cleanupExpired, startCleanup } from './cleanup.js';

const hour = 3600000;

test('очистка удаляет только просроченные задания с защитой от конкурирующего обработчика', async () => {
	const deleted = await cleanupExpired({ async query(sql) {
		assert.match(sql, /status = 'completed' AND completed_at <= now\(\) - interval '72 hours'/);
		assert.match(sql, /status = 'interrupted' AND last_progress_at <= now\(\) - interval '72 hours'/);
		assert.doesNotMatch(sql, /'active'|'waiting'/);
		assert.match(sql, /FOR UPDATE SKIP LOCKED/);
		assert.match(sql, /pg_try_advisory_xact_lock\(-e.card_id\)/);
		assert.match(sql, /DELETE FROM as_dfc.jobs j USING expired e\s+WHERE j.id = e.id/);
		return { rowCount: 2 };
	} });
	assert.equal(deleted, 2);
});

test('очистка при старте и каждый час без параллельного запуска, таймер останавливается', async t => {
	t.mock.timers.enable({ apis: ['setInterval'] });
	const gate = Promise.withResolvers();
	let calls = 0;
	const timer = startCleanup({ async query() {
		if (++calls === 1) await gate.promise;
		return { rowCount: 0 };
	} });
	assert.equal(calls, 1);
	t.mock.timers.tick(hour);
	assert.equal(calls, 1);
	gate.resolve();
	await tick();
	t.mock.timers.tick(hour - 1);
	assert.equal(calls, 1);
	t.mock.timers.tick(1);
	assert.equal(calls, 2);
	await tick();
	clearInterval(timer);
	t.mock.timers.tick(hour);
	assert.equal(calls, 2);
});

test('сбой и потеря ответа после удаления не останавливают следующие проходы и не раскрывают ошибку', async t => {
	t.mock.timers.enable({ apis: ['setInterval'] });
	let calls = 0, rows = 2, removed = 0;
	const failures = [];
	const timer = startCleanup({ async query() {
		if (++calls === 1) throw new Error('test secret');
		removed += rows;
		rows = 0;
		if (calls === 2) throw new Error('response lost');
		return { rowCount: 0 };
	} }, (...args) => failures.push(args));
	await tick();
	assert.equal(rows, 2);
	t.mock.timers.tick(hour);
	await tick();
	assert.equal(rows, 0);
	t.mock.timers.tick(hour);
	await tick();
	assert.equal(calls, 3);
	assert.equal(removed, 2);
	assert.deepEqual(failures, [[], []]);
	clearInterval(timer);
});
