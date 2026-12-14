import { reportContext } from './publish.js';
import { sourceField } from './upload.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { invoice, mixed, invoiceDoc, mixedDocs, answer } from './fixtures/classification.js';
import { classifyPackage } from './classify.js';
import { createReports } from './reports.js';

const [directory] = process.argv.slice(2);
if (!directory) throw new Error('Укажите новую папку для двух тестовых рапортов.');
const attachments = [{ id: 1, name: 'invoice-eur.pdf', data: invoice }, { id: 2, name: 'mixed-documents.pdf', data: mixed }];
const responses = [[invoiceDoc], mixedDocs];
const result = await classifyPackage(attachments, {
	model: 'test', createResponse: async () => answer({ documents: responses.shift(), issues: [] })
});
const { pdf, xlsx } = await createReports(result, new Date(),
	reportContext(7, { [sourceField]: attachments, ufCrm233ShiftReportVersion: 1 }));
await mkdir(directory, { mode: 0o700 });
await writeFile(join(directory, 'AS-DFC-report.pdf'), pdf);
await writeFile(join(directory, 'AS-DFC-report.xlsx'), xlsx);
console.log('Страниц оригинала:', result.originalPages, 'По тарифу:', result.units);
