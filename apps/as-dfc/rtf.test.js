import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { expandMessageRtf } from './rtf.js';

const mib = 1024 * 1024;
function block(type, payload, size = payload.length) {
	const bytes = Buffer.alloc(16 + payload.length);
	bytes.writeUInt32LE(bytes.length - 4);
	bytes.writeUInt32LE(size, 4);
	bytes.write(type, 8);
	payload.copy(bytes, 16);
	if (type === 'LZFu') bytes.writeUInt32LE((~crc32(payload, 0xffffffff)) >>> 0, 12);
	return bytes;
}

test('MSG: входной предел включает заголовок, проверяется независимо от размера результата', () => {
	const input = block('MELA', Buffer.alloc(16 * mib - 16));
	assert.equal(expandMessageRtf(input).length, input.length - 16);
	assert.throws(() => expandMessageRtf(Buffer.alloc(16 * mib + 1)), /Слишком большое/);
	assert.throws(() => expandMessageRtf(block('LZFu', Buffer.alloc(0), 32 * mib + 1)), /Слишком большое/);
	assert.throws(() => expandMessageRtf(block('MELA', Buffer.alloc(2), 1)), /размер/);
});

// A literal followed by overlapping back-references across the 4096-byte window.
function repeated(size) {
	const out = Buffer.alloc(Math.ceil(size / 17) * 3 + 16);
	let offset = 0, written = 0;
	for (;;) {
		const flags = offset++;
		for (let bit = 1; bit <= 128; bit <<= 1) {
			const left = size - written;
			if (!written || left === 1) {
				out[offset++] = 65;
				written++;
				continue;
			}
			out[flags] |= bit;
			const count = Math.min(17, left);
			const source = (207 + written - (left ? 1 : 0)) & 4095;
			out.writeUInt16BE((source << 4) | (count ? count - 2 : 0), offset);
			offset += 2;
			if (!left) return out.subarray(0, offset);
			written += count;
		}
	}
}

test('MSG: ровно 32 МиБ, перекрытия словаря, CRC и ложная длина', () => {
	const size = 32 * mib;
	const data = block('LZFu', repeated(size), size);
	const output = expandMessageRtf(data);
	assert.equal(output.length, size);
	assert.equal(output[0], 65);
	assert.equal(output.at(-1), 65);
	data.writeUInt32LE(size - 1, 4);
	assert.throws(() => expandMessageRtf(data), /размер|ссылка/);
	data[17] ^= 1;
	assert.throws(() => expandMessageRtf(data), /CRC/);
	assert.throws(() => expandMessageRtf(block('LZFu', Buffer.from([1, 0]), 3)), /Обрыв/);
});
