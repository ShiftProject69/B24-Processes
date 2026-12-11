import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import yauzl from 'yauzl';

export const inventoryByteLimit = 256 * 1024 * 1024;
const defaults = { maxDepth: 8, maxEntries: 10000, maxBytes: inventoryByteLimit };

function checkName(path) {
	const parts = path.split('/');
	if (parts.some(part => !part || part === '.' || part === '..' || /^[A-Za-z]:/.test(part)) ||
		/[\\\x00-\x1f]/.test(path)) throw new Error('Недопустимый путь в описи');
}

function isOfficePackage(entries) {
	const names = new Set(entries.map(entry => entry.fileName));
	if (names.has('mimetype') && names.has('META-INF/manifest.xml') && names.has('content.xml')) return true;
	return names.has('[Content_Types].xml') && ['word/document.xml', 'xl/workbook.xml', 'ppt/presentation.xml']
		.some(name => names.has(name));
}

// Byte budget includes the source attachments and the output of each decompression layer.
export async function buildInventory(attachments, options = {}) {
	const { maxDepth, maxEntries, maxBytes } = { ...defaults, ...options };
	const inventory = [];
	const paths = new Set();
	let bytes = 0;
	let count = 0;

	function charge(size, path) {
		bytes += size;
		if (bytes > maxBytes) throw new Error('Превышен лимит байтов: ' + path);
	}

	async function visit(data, path, sourceId, depth) {
		const signature = data.length >= 4 ? data.readUInt32LE(0) : 0;
		const isZip = signature === 0x04034b50 || signature === 0x06054b50 || /\.zip$/i.test(path);
		if (isZip) {
			let zip;
			try {
				zip = await yauzl.fromBufferPromise(data);
				const entries = [];
				for await (const entry of zip.eachEntry()) {
					if (++count > maxEntries) throw new Error('Превышен лимит записей');
					const relative = entry.fileName.replace(/\/$/, '');
					checkName(relative);
					const type = (entry.externalFileAttributes >>> 16) & 0xf000;
					if (type && type !== 0x8000 && type !== 0x4000) throw new Error('Особая запись: ' + relative);
					if (entry.isEncrypted()) throw new Error('Зашифрованная запись: ' + relative);
					if (entry.fileName.endsWith('/') || type === 0x4000) continue;
					if (relative.split('/').includes('__MACOSX') || /(^|\/)\.DS_Store$/.test(relative)) continue;
					entries.push(entry);
				}
				if (!isOfficePackage(entries)) {
					if (depth >= maxDepth) throw new Error('Превышена глубина ZIP');
					for (const entry of entries) {
						const child = path + '/' + entry.fileName;
						charge(entry.uncompressedSize, child);
						const stream = await zip.openReadStreamPromise(entry);
						const chunks = [];
						for await (const chunk of stream) chunks.push(chunk);
						const buffer = Buffer.concat(chunks);
						if (crc32(buffer) !== entry.crc32) throw new Error('Ошибка CRC: ' + child);
						await visit(buffer, child, sourceId, depth + 1);
					}
					return;
				}
			} catch (error) {
				throw new Error(path + ': ' + error.message, { cause: error });
			} finally {
				zip?.close();
			}
		} else if (/\.(rar|7z|tar|gz|bz2|xz|tgz)$/i.test(path)) {
			throw new Error('Неподдерживаемый тип архива: ' + path);
		}
		if (paths.has(path)) throw new Error('Повторяющийся полный путь: ' + path);
		paths.add(path);
		const row = { position: inventory.length + 1, sourceId, path, size: data.length,
			sha256: createHash('sha256').update(data).digest('hex') };
		inventory.push(row);
		if (options.onDocument) await options.onDocument(row, data);
	}

	let source = 0;
	for await (const { id, name, data } of attachments) {
		checkName(name);
		if (name.includes('/')) throw new Error('Имя вложения содержит путь');
		const path = String(++source).padStart(4, '0') + '/' + name;
		if (++count > maxEntries) throw new Error('Превышен лимит записей: ' + path);
		charge(data.length, path);
		await visit(data, path, id, 0);
	}
	return inventory;
}
