import { atStage } from './diagnostics.js';
import { createHash } from 'node:crypto';
import { crc32, gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { isAdditionalArchive, readAdditionalArchive } from './archive-reader.js';
import { readMail } from './mail.js';
import yauzl from 'yauzl';

export const inventoryByteLimit = 256 * 1024 * 1024;
const decompressGzip = promisify(gunzip);
const defaults = {
	maxDepth: 8, maxEntries: 10000,
	maxInputBytes: 512 * 1024 * 1024,
	maxExtractedBytes: 512 * 1024 * 1024
};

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

// Sources and the cumulative output of all nested containers have independent budgets.
export async function buildInventory(attachments, options = {}) {
	const { maxDepth, maxEntries, maxInputBytes, maxExtractedBytes } = { ...defaults, ...options };
	const inventory = [];
	const paths = new Set();
	let inputBytes = 0;
	let extractedBytes = 0;
	let count = 0;

	function charge(size, path) {
		extractedBytes += size;
		if (extractedBytes > maxExtractedBytes) throw new Error('Превышен лимит байтов: ' + path);
	}

	async function visit(data, path, sourceId, depth, mailBody = false) {
		if (/\.(eml|msg)$/i.test(path)) {
			if (depth >= maxDepth) throw new Error('Превышена глубина письма: ' + path);
			try {
				const { body, attachments } = await readMail(data, path);
				async function child(name, bytes, isBody = false) {
					if (++count > maxEntries) throw new Error('Превышен лимит записей');
					const childPath = path + '/' + name;
					charge(bytes.length, childPath);
					await visit(bytes, childPath, sourceId, depth + 1, isBody);
				}
				if (body?.trim()) await child('body.txt', Buffer.from(body), true);
				if (!body?.trim() && !attachments.length) throw new Error('Письмо пусто');
				for (const [index, attachment] of attachments.entries()) {
					checkName(attachment.name);
					if (attachment.name.includes('/')) throw new Error('Имя вложения содержит путь');
					await child(String(index + 1).padStart(4, '0') + '/' + attachment.name, attachment.data);
				}
				return;
			} catch (error) {
				throw new Error(path + ': ' + error.message, { cause:error });
			}
		}
		const signature = data.length >= 4 ? data.readUInt32LE(0) : 0;
		const isZip = signature === 0x04034b50 || signature === 0x06054b50 || /\.zip$/i.test(path);
		if (!mailBody && isZip) {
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
						const buffer = Buffer.alloc(entry.uncompressedSize);
						let offset = 0;
						for await (const chunk of stream) {
							buffer.set(chunk, offset);
							offset += chunk.length;
						}
						if (offset !== buffer.length) throw new Error('Неполная запись: ' + child);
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
		} else if (!mailBody && isAdditionalArchive(data, path)) {
			if (depth >= maxDepth) throw new Error('Превышена глубина архива: ' + path);
			try {
				// libarchive can accept a bad gzip trailer. zlib verifies CRC and bounds the output.
				if (data[0] === 0x1f && data[1] === 0x8b) {
					if (extractedBytes >= maxExtractedBytes) throw new Error('Превышен лимит байтов');
					data = await decompressGzip(data, { maxOutputLength: maxExtractedBytes - extractedBytes });
					charge(data.length, path);
				}
				await readAdditionalArchive(data, async (name, directory, size, read) => {
					if (++count > maxEntries) throw new Error('Превышен лимит записей');
					const relative = name.replace(/^(?:\.\/)+/, '').replace(/\/$/, '');
					if (directory && (name === '.' || /^(?:\.\/)+$/.test(name))) return;
					checkName(relative);
					if (directory) return;
					const child = path + '/' + relative;
					charge(size, child);
					if (relative.split('/').includes('__MACOSX') || /(^|\/)\.DS_Store$/.test(relative)) return;
					await visit(await read(), child, sourceId, depth + 1);
				});
				return;
			} catch (error) {
				throw new Error(path + ': ' + error.message, { cause: error });
			}
		}
		if (paths.has(path)) throw new Error('Повторяющийся полный путь: ' + path);
		paths.add(path);
		const row = { position: inventory.length + 1, sourceId, path, ...(mailBody ? { mailBody:true } : {}), size: data.length,
			sha256: createHash('sha256').update(data).digest('hex') };
		inventory.push(row);
		if (options.onDocument) await atStage('DOCUMENT', () => options.onDocument(row, data),
			{ scope:'document', position:row.position });
	}

	let source = 0;
	for await (const { id, name, data } of attachments) {
		checkName(name);
		if (name.includes('/')) throw new Error('Имя вложения содержит путь');
		const path = String(++source).padStart(4, '0') + '/' + name;
		if (++count > maxEntries) throw new Error('Превышен лимит записей: ' + path);
		inputBytes += data.length;
		const mail = /\.(eml|msg)$/i.test(name);
		const archive = /\.zip$/i.test(name) || isAdditionalArchive(data, name);
		await atStage('INVENTORY', async () => {
			if (inputBytes > maxInputBytes) throw new Error('Превышен лимит входных байтов: ' + path);
			await visit(data, path, id, 0);
		}, { scope:'source', position:source, review:true, code:mail ? 'MAIL_INVALID' : archive ? 'ARCHIVE_INVALID' : 'INPUT_INVALID' });
	}
	return inventory;
}
