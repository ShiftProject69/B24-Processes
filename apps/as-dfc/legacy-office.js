import WordExtractor from 'word-extractor';
import * as XLS from '@e965/xlsx';

export async function legacyOffice(data, extension) {
	if (data.subarray(0, 8).toString('hex') !== 'd0cf11e0a1b11ae1') {
		throw new Error('Ожидается бинарный документ Office ' + extension);
	}
	if (extension === '.doc') {
		const doc = await new WordExtractor().extract(data);
		const options = { filterUnicode: false };
		return [doc.getBody(options), doc.getHeaders(options), doc.getFootnotes(options),
			doc.getEndnotes(options), doc.getTextboxes(options)]
			.flatMap(part => part.split(/\r\n?|\n/)).filter(Boolean);
	}
	const book = XLS.read(data, { type: 'buffer', cellStyles: true, cellFormula: false, bookVBA: false });
	const values = [];
	for (const [index, name] of book.SheetNames.entries()) {
		if (book.Workbook?.Sheets?.[index]?.Hidden) continue;
		const sheet = book.Sheets[name];
		const addresses = Object.keys(sheet).filter(key => /^[A-Z]+[0-9]+$/.test(key))
			.map(key => ({ key, ...XLS.utils.decode_cell(key) })).sort((a,b) => a.r - b.r || a.c - b.c);
		for (const { key, r, c } of addresses) {
			if (sheet['!rows']?.[r]?.hidden || sheet['!cols']?.[c]?.hidden) continue;
			const cell = sheet[key];
			if (cell.v == null || cell.t === 'z') continue;
			const value = XLS.utils.format_cell(cell);
			if (value) values.push({ sheet: name, row: r + 1, address: key, value });
		}
	}
	return values;
}
