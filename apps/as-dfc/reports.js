import { calculateTariff } from './classify.js';
import { buffer } from 'node:stream/consumers';
import PdfPrinter from 'pdfmake';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import yauzl from 'yauzl';
import yazl from 'yazl';

const types = { invoice: 'Faktura / Invoice', bill: 'Rachunek / Bill', pro_forma: 'Pro forma / Pro forma invoice', contract: 'Umowa / Contract', statement: 'Wyciąg bankowy / Bank statement', other: 'Inny dokument / Other document' };
const imagePagesLabel = 'Strony źródłowe (PDF i obrazy) / Source pages (PDF and images)';
const green = '205A50';
const asset = name => fileURLToPath(new URL('./assets/' + name, import.meta.url));
const printer = new PdfPrinter({ Inter: { normal: asset('Inter-Regular.ttf'), bold: asset('Inter-SemiBold.ttf') } });

function calculationRows(result) {
	if (!result.files?.length || !Number.isSafeInteger(result.units)) throw new Error('Для рапорта нужен завершённый расчёт');
	const files = result.files.map(file => {
		const rows = [];
		for (const [i, doc] of file.documents.entries()) {
			for (const line of doc.lines) {
				const basis = line.currency ? 'Dokument / Document · ' + line.currency : (line.language === 'pl' ? 'Strona w jęz. polskim / Page in Polish' : 'Strona w innym języku / Non-Polish page');
				if (line.quantity * line.rate !== line.units) throw new Error('Ошибка строки тарифа');
				rows.push({ document: i + 1, type: types[doc.kind], pages: line.pages.join(', '), basis,
					quantity: line.quantity, rate: line.rate, units: line.units });
			}
		}
		if (file.issues?.length || !rows.length || rows.reduce((n, r) => n + r.units, 0) !== file.units) {
			throw new Error('Требуется сверка файла ' + file.path);
		}
		return { ...file, rows, types: [...new Set(rows.map(r => r.type))].join(', ') };
	});
	if (files.reduce((n, f) => n + f.units, 0) !== result.units ||
		files.reduce((n, f) => n + f.originalPages, 0) !== result.originalPages) throw new Error('Итог комплекта расходится с файлами');
	return files;
}

const fileHeaders = ['Plik / File', 'Rodzaj / Type', 'Strony oryginału / Original pages', 'Jednostki / Tariff units'];

function flowingPath(path) {
	return path.replace(/[^\s/]{24,}/gu, word => word.match(/.{1,14}/gu).join('\u200b')).replaceAll('/', '/\u200b');
}

function pdfTable(headers, widths, rows, caption, padding = 5) {
	return {
		margin: [0, caption ? 10 : 0, 0, 0],
		table: { headerRows: caption ? 2 : 1, keepWithHeaderRows: 1, widths, body: [
			...(caption ? [[{ text: flowingPath(caption), colSpan: headers.length, bold: true }, ...headers.slice(1).map(() => '')]] : []),
			headers.map(text => ({ text, bold: true, color: '#000000', fillColor: '#f3f3f5' })),
			...rows.map(row => row.map(value => String(value)))
		] },
		layout: { vLineWidth: () => 0, hLineWidth: () => 0.5, hLineColor: () => '#dddddf',
			paddingTop: () => padding, paddingBottom: () => padding }, fontSize: 10
	};
}

// These rows are shared by both renderers. Keep the existing totals in B2:B5.
function contextRows(context) {
	return [
		['ID karty / Card ID', context.cardId],
		['Wersja SHIFT / SHIFT version', context.shiftVersion],
		['Skrót wejścia / Input SHA-256', context.fingerprint],
		['Wersja taryfy / Tariff version', context.tariff],
		['Załączniki wejściowe / Incoming attachments', context.attachments]
	];
}

function readContext(summary) {
	// Old workbooks must still reproduce their original PDF and XLSX byte for byte.
	if (summary.rowCount === 5) return null;
	const [cardId, shiftVersion, fingerprint, tariff, attachments] =
		[6, 7, 8, 9, 10].map(n => summary.getCell('B' + n).value);
	if (summary.rowCount !== 10 || typeof cardId !== 'string' || !/^[1-9]\d*$/.test(cardId) ||
		typeof shiftVersion !== 'string' || !shiftVersion.trim() || shiftVersion.length > 128 ||
		typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint) ||
		typeof tariff !== 'string' || !Number.isSafeInteger(attachments) || attachments < 1) {
		throw new Error('Проверить сводку рапорта');
	}
	return { cardId, shiftVersion, fingerprint, tariff, attachments };
}

function pdfContext(context) {
	return {
		margin: [0, 0, 0, 15],
		table: { widths: [174, '*'], body: contextRows(context).map(([label, value], i) => [
			{ text:label, fontSize:8, color:'#405958' },
			{ text:i === 1 ? flowingPath(String(value)) : String(value), fontSize:i === 2 ? 7.5 : 9, bold:i !== 2, color:'#' + green }
		]) },
		layout: { hLineWidth: () => 0, vLineWidth: () => 0, fillColor: () => '#EEF5F3',
			paddingLeft: () => 7, paddingRight: () => 7, paddingTop: () => 4, paddingBottom: () => 4 }
	};
}

async function makePdf(result, files, reportDate, context) {
	const padding = context ? 3 : 5;
	const content = [
		{ image: asset('shift-logo-black.png'), width: 96, margin: [0, 0, 0, 16] },
		{ text: 'AS:DFC', color: '#535CE5', bold: true, fontSize: 9 },
		{ text: 'Raport z obliczenia liczby dokumentów / Document count report', fontSize: context ? 14 : 16, bold: true, margin: [0, 7, 0, 5] },
		{ text: 'Pliki / Files: ' + files.length + '     Dokumenty / Documents: ' + files.reduce((n,f) => n + f.documents.length, 0) +
			(files.some(f => f.characters != null) && !result.includesImages ? '     Strony PDF / PDF pages: ' : '     Strony / Pages: ') + result.originalPages, color: '#666666' },
		{ text: 'Suma jednostek / Total tariff units: ' + result.units, fontSize: 15, bold: true, margin: [0, 9, 0, 18] },
		...(context ? [pdfContext(context)] : []),
		pdfTable(fileHeaders, [157, 125, 92, 83], files.map(f => [flowingPath(f.path), f.types, f.originalPages ?? '—', f.units]), undefined, padding),
		{ text: 'Rozliczenie według pliku / Calculation by file', headlineLevel: 1, fontSize: 13, bold: true, margin: [0, 22, 0, 0] }
	];
	for (const f of files) {
		content.push(pdfTable(['Nr / No.', 'Rodzaj / Type', 'Strony / Pages', 'Reguła / Rule', 'Ilość × stawka / Qty × rate', 'Jednostki / Units'], [34, 96, 54, 127, 71, 58],
				f.rows.map(r => [r.document, r.type, r.pages, r.basis, r.quantity + ' × ' + r.rate, r.units]), f.characters == null ? f.path :
					f.path + ' · Znaki / Characters: ' + f.characters + ' · Strony obliczeniowe / Calculated pages: ' + f.calculatedPages, padding));
	}
	const doc = printer.createPdfKitDocument({ pageSize: 'A4', pageMargins: [51, 32, 51, 57], info: { title: 'Raport z obliczenia liczby dokumentów / Document count report', author: 'SHIFT', creationDate: reportDate },
		defaultStyle: { font: 'Inter', fontSize: 10, color: '#000000' }, content,
		pageBreakBefore: (node, next) => node.headlineLevel === 1 && next.length === 0,
		footer: (page, pages) => ({ columns: ['SHIFT', { text: page + ' / ' + pages, alignment: 'right' }], color: '#666666', margin: [51, 14, 51, 0], fontSize: 8 })
	});
	const bytes = buffer(doc);
	doc.end();
	return bytes;
}

async function makeWorkbook(result, files, reportDate, context) {
	const book = new ExcelJS.Workbook();
	book.created = book.modified = reportDate;
	const summary = book.addWorksheet('Podsumowanie - Summary');
	const registry = book.addWorksheet('Pliki - Files');
	const detail = book.addWorksheet('Obliczenia - Calculation');
	const hasText = files.some(f => f.characters != null);
	registry.addRow(hasText ? [...fileHeaders, 'Znaki / Characters', 'Strony obliczeniowe / Calculated pages'] : fileHeaders);
	detail.addRow(['Plik / File', 'Dokument / Document №', 'Rodzaj / Type', hasText ? 'Strony / Pages' : 'Strony oryginału / Original pages', 'Reguła / Rule', 'Ilość / Quantity', 'Stawka / Rate', 'Jednostki / Tariff units']);
	for (const f of files) {
		const start = detail.rowCount + 1;
		for (const r of f.rows) {
			const n = detail.rowCount + 1;
			detail.addRow([f.path, r.document, r.type, r.pages, r.basis, r.quantity, r.rate, { formula: 'F' + n + '*G' + n, result: r.units }]);
		}
		registry.addRow([f.path, f.types, f.originalPages, { formula: "SUM('Obliczenia - Calculation'!H" + start + ':H' + detail.rowCount + ')', result: f.units }, ...(f.characters == null ? [] : [f.characters, f.calculatedPages])]);
	}
	summary.addRows([['AS:DFC · Podsumowanie / Summary', 'Liczba / Count'], ['Pliki w rejestrze / Files in register', files.length],
		['Dokumenty / Documents', files.reduce((n, f) => n + f.documents.length, 0)],
		[result.includesImages ? imagePagesLabel : 'Strony oryginału / Original pages', { formula: "SUM('Pliki - Files'!C2:C" + registry.rowCount + ')', result: result.originalPages }],
		['Suma jednostek / Total tariff units', { formula: "SUM('Pliki - Files'!D2:D" + registry.rowCount + ')', result: result.units }]]);
	if (context) {
		summary.getCell('B1').value = 'Wartość / Value';
		summary.addRows(contextRows(context));
		for (let n = 2; n <= 10; n++) summary.getRow(n).height = n === 7 && context.shiftVersion.length > 60 ? 52 : 24;
		for (let n = 6; n <= 10; n++) {
			summary.getRow(n).eachCell(cell => {
				cell.fill = { type:'pattern', pattern:'solid', fgColor:{ argb:n % 2 ? 'FFF7FAF9' : 'FFEEF5F3' } };
			});
		}
		summary.getCell('B8').font = { name:'Consolas', size:9 };
	}
	for (const [sheet, widths] of [[summary, context ? [52, 72] : [34, 18]], [registry, hasText ? [48, 55, 24, 22, 18, 28] : [48, 55, 24, 22]], [detail, [48, 15, 24, 24, 30, 16, 12, 22]]]) {
		sheet.views = [{ state: 'frozen', ySplit: 1 }];
		widths.forEach((width, i) => { sheet.getColumn(i + 1).width = width; });
		sheet.eachRow(row => row.eachCell(cell => { cell.alignment = { vertical: 'middle', wrapText: true }; }));
		sheet.getRow(1).eachCell(cell => {
			cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
			cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + green } };
		});
		sheet.getRow(1).height = 38;
		if (sheet !== summary) sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: sheet.rowCount, column: widths.length } };
	}
	summary.getRow(5).font = { bold: true, color: { argb: 'FF' + green } };
	// ExcelJS timestamps each ZIP entry at write time. Keep the report reproducible on retry.
	const archive = await yauzl.fromBufferPromise(Buffer.from(await book.xlsx.writeBuffer()));
	const stable = new yazl.ZipFile();
	try {
		for await (const entry of archive.eachEntry()) {
			if (entry.fileName.endsWith('/')) continue;
			const data = await buffer(await archive.openReadStreamPromise(entry));
			stable.addBuffer(data, entry.fileName, { mtime: new Date(2000, 0, 1), forceDosTimestamp: true });
		}
	} finally {
		archive.close();
	}
	stable.end();
	return buffer(stable.outputStream);
}

export async function createReports(result, reportDate = new Date(), context = result.context) {
	const files = calculationRows(result);
	return { pdf: await makePdf(result, files, reportDate, context), xlsx: await makeWorkbook(result, files, reportDate, context) };
}

// Recover the published calculation from its visible detail rows. The publisher then
// regenerates and verifies the whole workbook before accepting it or adding the PDF.
export async function readReportCalculation(bytes, inventory) {
	const book = new ExcelJS.Workbook();
	await book.xlsx.load(bytes);
	const registry = book.getWorksheet('Pliki - Files');
	const detail = book.getWorksheet('Obliczenia - Calculation');
	const summary = book.getWorksheet('Podsumowanie - Summary');
	if (!detail || !summary || registry?.rowCount !== inventory.length + 1) throw new Error('Рапорт расходится с описью');
	const kinds = new Map(Object.entries(types).map(([kind, label]) => [label, kind]));
	let n = 2;
	const files = inventory.map((row, i) => {
		const record = registry.getRow(i + 2);
		const originalPages = record.getCell(3).value;
		const characters = record.getCell(5).value;
		const calculatedPages = record.getCell(6).value;
		const text = originalPages === null;
		const validPages = text
			? Number.isSafeInteger(characters) && characters > 0 && calculatedPages === Math.ceil(characters / 1125)
			: Number.isSafeInteger(originalPages) && originalPages > 0 && characters == null && calculatedPages == null;
		if (record.getCell(1).value !== row.path || !validPages) {
			throw new Error('Проверить реестр рапорта');
		}
		const groups = [];
		while (n <= detail.rowCount && detail.getCell('A' + n).value === row.path) {
			const [, , number, type, range, basis] = detail.getRow(n++).values;
			const kind = kinds.get(type);
			const currency = /^Dokument \/ Document · ([A-Z]{3})$/.exec(basis)?.[1] ?? null;
			const language = basis === 'Strona w jęz. polskim / Page in Polish' ? 'pl' :
				basis === 'Strona w innym języku / Non-Polish page' ? 'other' : 'unknown';
			if (number === groups.length + 1) groups.push({ kind, currency, pages: [] });
			const doc = groups.at(-1);
			if (!doc || number !== groups.length || kind !== doc.kind || currency !== doc.currency) throw new Error('Проверить строки документа');
			for (const page of String(range).split(', ')) doc.pages.push({ number: Number(page), language });
		}
		const documents = calculateTariff(groups, text ? calculatedPages : originalPages, text);
		const units = documents.reduce((sum, d) => sum + d.units, 0);
		if (units !== record.getCell(4).result) throw new Error('Проверить итог файла в рапорте');
		return { ...row, ...(text ? { characters, calculatedPages } : {}), originalPages, documents, units, issues: [] };
	});
	const units = files.reduce((sum, f) => sum + f.units, 0);
	if (n !== detail.rowCount + 1 || units !== summary.getCell('B5').result) throw new Error('Проверить итог рапорта');
	const includesImages = summary.getCell('A4').value === imagePagesLabel;
	return { files, units, context:readContext(summary), ...(includesImages ? { includesImages } : {}), originalPages: files.reduce((sum, f) => sum + f.originalPages, 0) };
}
