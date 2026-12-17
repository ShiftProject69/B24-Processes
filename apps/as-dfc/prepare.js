import { legacyOffice } from './legacy-office.js';
import { openDocument } from './open-document.js';
import { rtfText } from './rtf.js';
import { extname } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { crc32 } from 'node:zlib';
import { imageFormat, prepareImages } from './images.js';
import { tableValues, xmlValues } from './bank-files.js';
import ExcelJS from 'exceljs';
import iconv from 'iconv-lite';
import SSF from 'ssf';
import { SaxesParser } from 'saxes';
import yauzl from 'yauzl';
import { countPdfPages } from '../../shared/pdf/pages.js';
import { inventoryByteLimit } from './inventory.js';

function decodeText(data, fallback = 'utf-8') {
	const encoding = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' :
		data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : fallback;
	return new TextDecoder(encoding, { fatal: true }).decode(data);
}

function decodePlainText(data) {
	try {
		return decodeText(data);
	} catch (error) {
		// Respect explicit Unicode markers. CP852 decodes arbitrary bytes, so
		// restrict this fallback to bank exports with MT940 transaction fields.
		if (error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA' ||
			(data.length >= 2 && [0xfffe, 0xfeff].includes(data.readUInt16BE(0))) ||
			(data.length >= 3 && data.readUIntBE(0, 3) === 0xefbbbf)) throw error;
		const text = iconv.decode(data, 'cp852');
		if (!/^:20:/m.test(text) || !/^:61:/m.test(text) || !/^:86:/m.test(text) ||
			/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw error;
		return text;
	}
}

const pageSize = 1125;

function textResult(blocks) {
	let characters = 0;
	const textPages = [];
	let page = '';
	const plain = [];
	for (const block of blocks) {
		const value = typeof block === 'string' ? block : block.value;
		plain.push(value);
		if (!value) continue;
		const label = block.context ? '[' + block.context + '] ' : '';
		if (page) page += '\n';
		page += label;
		for (const character of value) {
			if (!page) page = label;
			page += character;
			if (++characters % pageSize === 0) {
				textPages.push(page);
				page = '';
			}
		}
	}
	if (page) textPages.push(page);
	return { kind: 'text', text: plain.join('\n'), textPages, originalPages: null, characters,
		calculatedPages: textPages.length };
}

function cellText(cell, date1904) {
	let value = cell.value;
	if (cell.isMerged && cell.master !== cell) return '';
	if (cell.type === ExcelJS.ValueType.Formula) value = cell.result;
	if (value == null) return '';
	if (value instanceof Date) {
		const serial = value.getTime() / 86400000 + 25569 - (date1904 ? 1462 : 0);
		return SSF.format(cell.numFmt || 'yyyy-mm-dd', serial, { date1904 });
	}
	if (typeof value === 'number') return SSF.format(cell.numFmt || 'General', value);
	if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
	if (typeof value === 'string') return value;
	if (value.richText) return value.richText.map(run => run.text).join('');
	if (value.hyperlink) return String(value.text);
	if (value.error) return value.error;
	throw new Error('Неизвестный тип ячейки ' + cell.address);
}

// Only displayed cell values count towards the tariff. Keep every row intact
// for the model, including rows that span more than one calculated page.
function workbookResult(cells) {
	const sheets = [];
	let characters = 0;
	for (const { sheet, row, address, value } of cells) {
		if (sheets.at(-1)?.name !== sheet) sheets.push({ name: sheet, rows: [] });
		const rows = sheets.at(-1).rows;
		if (rows.at(-1)?.row !== row) {
			rows.push({ row, from: Math.floor(characters / pageSize) + 1, cells: {} });
		}
		const current = rows.at(-1);
		current.cells[address] = value;
		for (const _ of value) characters++;
		current.to = Math.ceil(characters / pageSize);
	}
	return { kind: 'text', text: cells.map(cell => cell.value).join('\n'), sheets,
		originalPages: null, characters, calculatedPages: Math.ceil(characters / pageSize) };
}

async function prepareWorkbook(data) {
	const book = new ExcelJS.Workbook();
	await book.xlsx.load(data);
	const blocks = [];
	for (const sheet of book.worksheets) {
		if (sheet.state !== 'visible') continue;
		sheet.eachRow(row => {
			if (row.hidden) return;
			row.eachCell((cell, column) => {
				if (sheet.getColumn(column).hidden) return;
				const value = cellText(cell, book.properties.date1904);
				if (value) blocks.push({ sheet: sheet.name, row: row.number, address: cell.address, value });
			});
		});
	}
	return workbookResult(blocks);
}

function xmlParser() {
	const parser = new SaxesParser({ xmlns: true });
	parser.on('doctype', () => { throw new Error('DOCTYPE в документе не поддерживается'); });
	return parser;
}

const wordNamespace = new Set([
	'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
	'http://purl.oclc.org/ooxml/wordprocessingml/main'
]);

function wordParagraphs(xml) {
	const parser = xmlParser();
	const paragraphs = [];
	let paragraph = '', inText = false;
	parser.on('opentag', tag => {
		if (!wordNamespace.has(tag.uri)) return;
		if (tag.local === 't') inText = true;
		if (tag.local === 'tab') paragraph += '\t';
		if (tag.local === 'br' || tag.local === 'cr') paragraph += '\n';
	});
	parser.on('text', value => { if (inText) paragraph += value; });
	parser.on('closetag', tag => {
		if (!wordNamespace.has(tag.uri)) return;
		if (tag.local === 't') inText = false;
		if (tag.local === 'p') {
			paragraphs.push(paragraph);
			paragraph = '';
		}
	});
	parser.write(xml).close();
	return paragraphs;
}

async function prepareOffice(data, extension) {
	const zip = await yauzl.fromBufferPromise(data);
	let size = 0;
	let main = false;
	const paragraphs = [];
	try {
		for await (const entry of zip.eachEntry()) {
			size += entry.uncompressedSize;
			if (size > inventoryByteLimit) throw new Error('Превышен лимит распаковки офисного файла');
			if (extension === '.odt' || extension === '.ods') {
				if (entry.fileName !== 'content.xml') continue;
				const bytes = await buffer(await zip.openReadStreamPromise(entry));
				if (main || crc32(bytes) !== entry.crc32) throw new Error('Повреждён OpenDocument');
				main = true;
				for (const value of openDocument(decodeText(bytes), xmlParser(), extension, inventoryByteLimit)) paragraphs.push(value);
			} else if (extension === '.xlsx') {
				if (entry.fileName === 'xl/workbook.xml') main = true;
			} else if (/^word\/(document|header\d+|footer\d+)\.xml$/.test(entry.fileName)) {
				if (entry.fileName === 'word/document.xml') main = true;
				const bytes = await buffer(await zip.openReadStreamPromise(entry));
				if (crc32(bytes) !== entry.crc32) throw new Error('Повреждён компонент Word');
				for (const text of wordParagraphs(decodeText(bytes))) paragraphs.push(text);
			}
		}
	} finally {
		zip.close();
	}
	if (!main) throw new Error('Отсутствует основной документ ' + extension);
	return extension === '.xlsx' ? prepareWorkbook(data) : textResult(paragraphs);
}

export async function prepareDocument(path, data) {
	if (data.subarray(0, 5).toString() === '%PDF-') {
		return { kind: 'pdf', originalPages: countPdfPages(data), data };
	}
	const image = imageFormat(data);
	if (image) return prepareImages(data, image);
	const ext = extname(path).toLowerCase();
	if (ext === '.rtf' || (ext === '.doc' && data.toString('ascii', 0, 5) === '{\\rtf')) {
		return textResult((await rtfText(data)).split(/\r?\n/).filter(Boolean));
	}
	if (ext === '.xls') return workbookResult(await legacyOffice(data, ext));
	if (ext === '.doc') return textResult(await legacyOffice(data, ext));
	if (['.docx', '.xlsx', '.odt', '.ods'].includes(ext)) return prepareOffice(data, ext);
	if (ext === '.csv' || ext === '.tsv') return textResult(await tableValues(decodeText(data), ext));
	if (ext === '.xml') {
		const header = data.subarray(0, 256).toString('latin1');
		let encoding = /^<\?xml\s+[^?]*?encoding=["']([^"']+)["']/i.exec(header)?.[1];
		if (header.startsWith('<\0')) encoding = 'utf-16le';
		if (header.startsWith('\0<')) encoding = 'utf-16be';
		return textResult(xmlValues(decodeText(data, encoding), xmlParser()));
	}
	if (['.txt', '.mt940', '.sta', '.940'].includes(ext)) return textResult([decodePlainText(data)]);
	throw new Error('Не поддерживается подготовка файла ' + path);
}
