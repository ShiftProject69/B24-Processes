import { PDFDocument } from 'pdf-lib';

export const pdfByteLimit = 50_000_000;

// Successive ranges share one full page so the model classifies both sides of each boundary.
export async function* pdfRanges(data, expectedPages, limit = pdfByteLimit) {
	const source = await PDFDocument.load(data);
	if (source.getPageCount() !== expectedPages) throw new Error('Расходится число страниц PDF');
	let start = 0;
	let length = Math.max(2, Math.floor(expectedPages * limit / data.length));
	while (start < expectedPages) {
		length = Math.min(length, expectedPages - start);
		const part = await PDFDocument.create();
		const indices = Array.from({ length }, (_, i) => start + i);
		for (const page of await part.copyPages(source, indices)) part.addPage(page);
		const bytes = Buffer.from(await part.save());
		if (bytes.length >= limit) {
			if (length <= 2) throw new Error('Страницы ' + (start + 1) + '–' + (start + length) + ' не помещаются в запрос PDF');
			length = Math.max(2, Math.floor(length / 2));
			continue;
		}
		yield { start, length, bytes };
		if (start + length === expectedPages) return;
		start += length - 1;
	}
}
