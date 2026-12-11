import { readFile } from 'node:fs/promises';

export const invoice = await readFile(new URL('./invoice-eur.pdf', import.meta.url));
export const mixed = await readFile(new URL('./mixed-documents.pdf', import.meta.url));
export const pages = (...languages) => languages.map((language, index) => ({ number: index + 1, language }));
export const invoiceDoc = { kind: 'invoice', currency: 'EUR', pages: pages('pl', 'pl', 'pl') };
export const mixedDocs = [
	{ kind: 'invoice', currency: 'PLN', pages: pages('pl') },
	{ kind: 'contract', currency: null, pages: [{ number: 2, language: 'pl' }, { number: 3, language: 'pl' }] },
	{ kind: 'statement', currency: null, pages: [{ number: 4, language: 'other' }] }
];
export const answer = classification => ({ status: 'completed', output: [{ type: 'message', content: [
	{ type: 'output_text', text: JSON.stringify(classification) }
] }] });
