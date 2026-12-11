import { spawnSync } from 'node:child_process';

export function countPdfPages(data) {
	const info = spawnSync('pdfinfo', ['-'], { input: data, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
	const pages = Number(info.stdout?.match(/^Pages:\s+(\d+)/m)?.[1]);
	if (info.status !== 0 || !pages) throw new Error('Для подсчёта страниц требуется pdfinfo и читаемый PDF.');
	return pages;
}
