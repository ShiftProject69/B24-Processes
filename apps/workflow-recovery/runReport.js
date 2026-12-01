import { mkdir, open, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const directory = '/var/log/b24-processes/workflow-recovery/';
const week = 7 * 24 * 60 * 60 * 1000;
const reportName = /^recovery-(\d{13})-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.jsonl$/;

export async function openRunReport(dir = directory) {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const now = Date.now();
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const match = reportName.exec(entry.name);
		if (entry.isFile() && match && Number(match[1]) < now - week) {
			await unlink(join(dir, entry.name)).catch(error => {
				if (error.code !== 'ENOENT') throw error;
			});
		}
	}
	const file = await open(join(dir, `recovery-${now}-${randomUUID()}.jsonl`), 'wx', 0o600);
	return {
		async write(event, fields = {}) {
			const line = JSON.stringify({ at: new Date().toISOString(), event, ...fields }, (key, value) => {
				if (key === 'crmUrl') return undefined;
				if (typeof value !== 'string') return value;
				const safe = value.replace(/https?:\/\/[^\s]+/gi, '[URL]');
				return process.env.BITRIX_TOKEN ? safe.replaceAll(process.env.BITRIX_TOKEN, '[redacted]') : safe;
			});
			await file.writeFile(line + '\n');
		},
		close: () => file.close()
	};
}
