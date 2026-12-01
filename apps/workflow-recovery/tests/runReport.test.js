import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openRunReport } from '../runReport.js';

test('prunes only expired reports and writes private, redacted JSONL during the run', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'recovery-test-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const name = days => `recovery-${Date.now() - days * 86400000}-${randomUUID()}.jsonl`;
	const expired = name(8);
	const recent = name(6);
	for (const file of [expired, recent, 'other.jsonl']) await writeFile(join(dir, file), '');
	const log = await openRunReport(dir);
	try {
		const files = await readdir(dir);
		assert.ok(!files.includes(expired));
		assert.ok(files.includes(recent) && files.includes('other.jsonl'));
		const current = join(dir, files.find(file => file !== recent && file !== 'other.jsonl'));
		await log.write('run_started');
		await log.write('error', { workflowId: 'old', message: 'Failure https://example.invalid/rest/1/secret/start' });
		const data = await readFile(current, 'utf8');
		const rows = data.trimEnd().split('\n').map(line => JSON.parse(line));
		assert.deepEqual(rows.map(row => row.event), ['run_started', 'error']);
		assert.equal(rows[1].workflowId, 'old');
		assert.ok(!data.includes('secret'));
		assert.equal((await stat(current)).mode & 0o777, 0o600);
	} finally {
		await log.close();
	}
});
