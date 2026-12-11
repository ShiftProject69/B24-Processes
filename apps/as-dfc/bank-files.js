import { parseString } from '@fast-csv/parse';

function csvDelimiter(text) {
	// Count separators outside quoted fields over complete records. Prefer a delimiter
	// producing the same number of columns across rows (decimal commas are common).
	const candidates = [',', ';', '\t'];
	const counts = candidates.map(() => [0]);
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === '"') {
			if (quoted && text[i + 1] === '"') i++;
			else quoted = !quoted;
		} else if (!quoted) {
			if (c === '\r' || c === '\n') {
				if (c === '\r' && text[i + 1] === '\n') i++;
				if (counts[0].length === 12) break;
				if (counts.some(rows => rows.at(-1))) counts.forEach(rows => rows.push(0));
			} else {
				const index = candidates.indexOf(c);
				if (index >= 0) counts[index][counts[index].length - 1]++;
			}
		}
	}
	const scores = counts.map(rows => {
		const first = rows.find(n => n > 0);
		if (first == null) return 0;
		return rows.filter(n => n === first).length;
	});
	const best = Math.max(...scores);
	// A semicolon-separated first record followed by decimal commas favours semicolon.
	if (scores[1] === best && counts[1][0] > 0 && counts[0][0] === 0) return ';';
	return candidates[scores.indexOf(best)];
}

export async function tableValues(text, extension) {
	const directive = extension === '.csv' && /^sep=([,;\t])(?:\r\n|\r|\n)/i.exec(text);
	const delimiter = extension === '.tsv' ? '\t' : directive ? directive[1] : csvDelimiter(text);
	const parser = parseString(directive ? text.slice(directive[0].length) : text, { delimiter });
	const values = [];
	let rowNumber = 0;
	for await (const row of parser) {
		rowNumber++;
		for (const [i, value] of row.entries()) {
			if (value) values.push({ value, context: 'R' + rowNumber + 'C' + (i + 1) });
		}
	}
	return values;
}

export function xmlValues(xml, parser) {
	const path = [];
	const values = [];
	let pending = '';
	function flush() {
		if (pending.trim()) values.push({ value: pending, context: path.join('/') });
		pending = '';
	}
	parser.on('opentag', node => {
		flush();
		const attrs = Object.values(node.attributes)
			.filter(a => a.uri !== 'http://www.w3.org/2000/xmlns/' && a.uri !== 'http://www.w3.org/2001/XMLSchema-instance')
			.map(a => a.local + '=' + JSON.stringify(a.value));
		path.push([node.local, ...attrs].join(' '));
	});
	parser.on('text', value => { pending += value; });
	parser.on('cdata', value => { pending += value; });
	parser.on('closetag', () => { flush(); path.pop(); });
	parser.write(xml).close();
	return values;
}
