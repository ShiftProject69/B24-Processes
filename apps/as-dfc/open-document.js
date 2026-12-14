// Only content.xml contributes text. Styles and metadata never enter the prompt.
const ns = name => 'urn:oasis:names:tc:opendocument:xmlns:' + name + ':1.0';
const office = ns('office'), text = ns('text'), table = ns('table'), style = ns('style');
function attr(tag, uri, local) {
	return Object.values(tag.attributes).find(a => a.uri === uri && a.local === local)?.value;
}
function repeat(value) {
	const n = Number(value ?? 1);
	if (!Number.isSafeInteger(n) || n < 1 || n > 1048576) throw new Error('Некорректный повтор в OpenDocument');
	return n;
}

export function openDocument(xml, parser, extension, byteLimit) {
	const spreadsheet = extension === '.ods';
	const blocks = [], hiddenStyles = new Set();
	let hidden = 0, body = false, found = false, paragraph, cell, row, styleName;
	let column = 0, hiddenColumns = [], length = 0;
	function append(value, copies = 1) {
		if (!value) return;
		length += (Buffer.byteLength(value) + 1) * copies;
		if (length > byteLimit || blocks.length + copies > 1000000) throw new Error('Превышен объём OpenDocument');
		for (let i = 0; i < copies; i++) blocks.push(value);
	}
	parser.on('opentag', tag => {
		const { uri, local } = tag;
		if (hidden) { hidden++; return; }
		if (uri === style && local === 'style') styleName = attr(tag, style, 'name');
		if (uri === style && local === 'table-properties' && attr(tag, table, 'display') === 'false' && styleName) {
			hiddenStyles.add(styleName);
		}
		if (uri === office && local === (spreadsheet ? 'spreadsheet' : 'text')) found = body = true;
		if (!body) return;
		if ((uri === office && local === 'annotation') || (uri === text && local === 'tracked-changes')) {
			hidden = 1; return;
		}
		if (spreadsheet && uri === table) {
			const invisible = ['collapse','filter'].includes(attr(tag, table, 'visibility'));
			if (local === 'table') {
				column = 0;
				hiddenColumns = [];
				if (attr(tag, table, 'display') === 'false' || hiddenStyles.has(attr(tag, table, 'style-name'))) hidden = 1;
			} else if (local === 'table-column') {
				const end = column + repeat(attr(tag, table, 'number-columns-repeated'));
				if (invisible) hiddenColumns.push([column, end]);
				column = end;
			} else if (local === 'table-row') {
				if (invisible) { hidden = 1; return; }
				row = { count: repeat(attr(tag, table, 'number-rows-repeated')), start: blocks.length };
				column = 0;
			} else if (local === 'table-cell' || local === 'covered-table-cell') {
				const start = column;
				column += repeat(attr(tag, table, 'number-columns-repeated'));
				if (!row || local === 'covered-table-cell') { hidden = 1; return; }
				let count = column - start;
				for (const [left, right] of hiddenColumns) count -= Math.max(0, Math.min(column, right) - Math.max(start, left));
				const fallback = ['string-value','value','date-value','time-value','boolean-value']
					.map(key => attr(tag, office, key)).find(v => v != null);
				cell = { count, lines: [], fallback };
			}
		}
		if (uri !== text) return;
		if (local === 'p' || local === 'h') paragraph = '';
		if (paragraph === undefined) return;
		if (local === 's') paragraph += ' '.repeat(repeat(attr(tag, text, 'c')));
		if (local === 'tab') paragraph += '\t';
		if (local === 'line-break') paragraph += '\n';
	});
	parser.on('text', value => { if (!hidden && paragraph !== undefined) paragraph += value; });
	parser.on('closetag', ({ uri, local }) => {
		if (hidden) { hidden--; return; }
		if (uri === style && local === 'style') styleName = undefined;
		if (!body) return;
		if (uri === office && (local === 'text' || local === 'spreadsheet')) body = false;
		if (uri === text && (local === 'p' || local === 'h')) {
			if (!spreadsheet) append(paragraph);
			else if (cell && paragraph) cell.lines.push(paragraph);
			paragraph = undefined;
		}
		if (uri === table && local === 'table-cell' && cell) {
			append(cell.lines.join('\n') || cell.fallback, cell.count);
			cell = undefined;
		}
		if (uri === table && local === 'table-row' && row) {
			const end = blocks.length;
			if (end > row.start) {
				for (let i = 1; i < row.count; i++) for (let j = row.start; j < end; j++) append(blocks[j]);
			}
			row = undefined;
		}
	});
	parser.write(xml).close();
	if (!found) throw new Error('Не найдено содержимое OpenDocument ' + extension);
	return blocks;
}
