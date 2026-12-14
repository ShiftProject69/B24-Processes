import { crc32 } from 'node:zlib';
import { Tokenize, deEncapsulateSync } from 'rtf-stream-parser';
import { convert } from 'html-to-text';

const ignored = new Set(['fonttbl','colortbl','stylesheet','info','pict','object','fldinst','listtable',
	'listoverridetable','filetbl','datastore','xmlnstbl','themedata','annotation','revtbl','generator']);
const characters = new Map(Object.entries({
	par:'\n', line:'\n', row:'\n', cell:'\n', tab:'\t', page:'\n', emdash:'—', endash:'–',
	lquote:'‘', rquote:'’', ldblquote:'“', rdblquote:'”', bullet:'•', '~':'\u00a0', '_':'‑', '{':'{', '}':'}', '\\':'\\'
}));
function decoder(code) {
	const label = String(code).replace(/^cp/, '');
	return new TextDecoder(label === '65001' ? 'utf-8' : /^\d+$/.test(label) ? 'windows-' + label : label,
		{ fatal: true });
}

// MS-OXRTFCP initial 207 bytes of the 4096-byte sliding dictionary.
const seed = Buffer.from('{\\rtf1\\ansi\\mac\\deff0\\deftab720{\\fonttbl;}{\\f0\\fnil \\froman \\fswiss ' +
	'\\fmodern \\fscript \\fdecor MS Sans SerifSymbolArialTimes New RomanCourier' +
	'{\\colortbl\\red0\\green0\\blue0\r\n\\par \\pard\\plain\\f0\\fs20\\b\\i\\u\\tab\\tx');

export function expandMessageRtf(bytes) {
	if (bytes.length > 16 * 1024 * 1024) throw new Error('Слишком большое тело RTF в MSG');
	const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
	if (data.length < 16 || data.readUInt32LE(0) !== data.length - 4) throw new Error('Повреждён заголовок RTF в MSG');
	const size = data.readUInt32LE(4);
	if (size > 32 * 1024 * 1024) throw new Error('Слишком большое тело RTF в MSG');
	const type = data.toString('latin1', 8, 12);
	const payload = data.subarray(16);
	if (type === 'MELA') {
		if (payload.length !== size) throw new Error('Расходится размер RTF в MSG');
		return payload;
	}
	if (type !== 'LZFu') throw new Error('Неизвестный формат RTF в MSG');
	// MS-OXRTFCP starts CRC with zero and omits the final complement.
	const crc = (~crc32(payload, 0xffffffff)) >>> 0;
	if (data.readUInt32LE(12) !== crc) throw new Error('Ошибка CRC тела RTF в MSG');

	// Prefix the fixed output buffer with the dictionary. References can overlap
	// the bytes being written. Never expand past the declared size.
	const output = Buffer.alloc(seed.length + size);
	seed.copy(output);
	let pos = seed.length, i = 0;
	while (i < payload.length) {
		const flags = payload[i++];
		for (let bit = 1; bit <= 128 && i < payload.length; bit <<= 1) {
			if (!(flags & bit)) {
				if (pos >= output.length) throw new Error('Превышен размер RTF в MSG');
				output[pos++] = payload[i++];
				continue;
			}
			if (i + 2 > payload.length) throw new Error('Обрыв ссылки RTF в MSG');
			const token = payload.readUInt16BE(i);
			i += 2;
			const distance = (pos - (token >>> 4)) & 4095;
			if (!distance) {
				if (pos !== output.length) throw new Error('Неполное тело RTF в MSG');
				return output.subarray(seed.length);
			}
			const end = pos + (token & 15) + 2;
			if (distance > pos || end > output.length) throw new Error('Некорректная ссылка RTF в MSG');
			while (pos < end) {
				output[pos] = output[pos - distance];
				pos++;
			}
		}
	}
	throw new Error('Нет конца сжатого тела RTF в MSG');
}

export async function rtfText(data) {
	if (!data.subarray(0, 6).equals(Buffer.from('{\\rtf1'))) throw new Error('Некорректный RTF');
	if (/\\fromhtml1\b/i.test(data.toString('latin1', 0, 1024))) {
		const { text } = deEncapsulateSync(data, { mode: 'html', decode: (b, enc) => decoder(enc).decode(b) });
		return convert(text, { wordwrap: false, limits: { maxInputLength: text.length },
			selectors: [{ selector: 'a', options: { ignoreHref: true } }, { selector: 'img', format: 'skip' }] });
	}
	const tokens = new Tokenize();
	const stack = [];
	let state = { decode: decoder(1252), uc: 1 }, skip = 0, output = '';
	tokens.end(data);
	for await (const { type, word, param, data: bytes } of tokens) {
		if (type === 0) {
			if (stack.length > 512) throw new Error('Слишком глубокая вложенность RTF');
			stack.push(state);
			state = { ...state };
			skip = 0;
		} else if (type === 1) {
			if (!stack.length) throw new Error('Лишняя скобка RTF');
			state = stack.pop();
			skip = 0;
		} else if (!stack.length) {
			if (type !== 3 || bytes.toString().replace(/\0/g, '').trim()) throw new Error('Лишние данные RTF');
		} else if (state.ignore) continue;
		else if (word === '*' || ignored.has(word)) state.ignore = true;
		else if (word === 'v') state.hidden = param !== 0;
		else if (word === 'ansicpg') state.decode = decoder(param);
		else if (word === 'uc') state.uc = param;
		else if (state.hidden) continue;
		else if (word === 'u') {
			output += String.fromCharCode(param);
			skip = state.uc;
		} else if (type === 3 || word === "'") {
			output += state.decode.decode(bytes.subarray(skip));
			skip = Math.max(0, skip - bytes.length);
		} else if (characters.has(word)) {
			if (skip) skip--;
			else output += characters.get(word);
		}
	}
	if (stack.length) throw new Error('Незавершённый RTF');
	return output;
}
