import { promisify } from 'node:util';

// Additional formats are read from RAM using the system libarchive. No entry is extracted to disk.
const signatures = [
	Buffer.from('526172211a07', 'hex'), Buffer.from('377abcaf271c', 'hex'),
	Buffer.from('1f8b', 'hex'), Buffer.from('425a68', 'hex'), Buffer.from('fd377a585a00', 'hex')
];

export function isAdditionalArchive(data, path) {
	return signatures.some(sig => data.subarray(0, sig.length).equals(sig)) ||
		data.toString('ascii', 257, 262) === 'ustar' ||
		/\.(rar|7z|tar|gz|bz2|xz|tgz|tbz2?|txz)$/i.test(path);
}

let api;
async function loadApi() {
	const { default: koffi } = await import('koffi');
	// Linux Node starts with LC_CTYPE=C even when LANG is UTF-8. libarchive
	// uses LC_CTYPE to decode TAR paths before returning them as UTF-8.
	if (process.platform === 'linux') {
		const setLocale = koffi.load('libc.so.6').func('str setlocale(int, str)');
		const LC_CTYPE = 0;
		if (!setLocale(LC_CTYPE, 'C.UTF-8')) throw new Error('Для распаковки требуется локаль C.UTF-8');
	}
	const lib = koffi.load(process.platform === 'darwin' ? '/usr/lib/libarchive.dylib' : 'libarchive.so.13');
	const bind = (name, result, args) => lib.func(name, result, args);
	return {
		create: bind('archive_read_new', 'void *', []),
		free: bind('archive_read_free', 'int', ['void *']),
		support: Object.fromEntries(['format_tar', 'format_rar', 'format_rar5', 'format_7zip',
			'filter_bzip2', 'filter_xz'].map(name =>
			[name, bind('archive_read_support_' + name, 'int', ['void *'])])),
		open: promisify(bind('archive_read_open_memory', 'int', ['void *', 'void *', 'size_t']).async),
		next: promisify(lib.func('int archive_read_next_header(void *archive, _Out_ void **entry)').async),
		name: bind('archive_entry_pathname_utf8', 'str', ['void *']),
		type: bind('archive_entry_filetype', 'uint32', ['void *']),
		link: bind('archive_entry_hardlink', 'void *', ['void *']),
		encrypted: bind('archive_entry_is_encrypted', 'int', ['void *']),
		size: bind('archive_entry_size', 'int64', ['void *']),
		read: promisify(bind('archive_read_data', 'intptr_t', ['void *', 'void *', 'size_t']).async),
		error: bind('archive_error_string', 'str', ['void *'])
	};
}

export async function readAdditionalArchive(data, onEntry) {
	const lib = await (api ??= loadApi());
	const archive = lib.create();
	if (!archive) throw new Error('Не удалось открыть архив в памяти');
	function check(status) {
		if (status < 0) throw new Error(lib.error(archive) || 'Ошибка чтения архива');
	}
	try {
		for (const support of Object.values(lib.support)) check(support(archive));
		check(await lib.open(archive, data, data.length));
		for (;;) {
			const entry = [null];
			const status = await lib.next(archive, entry);
			if (status === 1) break; // ARCHIVE_EOF
			check(status);
			const name = lib.name(entry[0]);
			if (name == null) throw new Error('Не удалось прочитать имя записи архива');
			if (lib.encrypted(entry[0])) throw new Error('Зашифрованная запись: ' + name);
			const type = lib.type(entry[0]);
			if ((type !== 0o100000 && type !== 0o040000) || lib.link(entry[0])) {
				throw new Error('Особая запись: ' + name);
			}
			const size = Number(lib.size(entry[0]));
			if (!Number.isSafeInteger(size) || size < 0) throw new Error('Некорректный размер: ' + name);
			await onEntry(name, type === 0o040000, size, async () => {
				// The caller validates the size against the shared inventory budget before allocation.
				const out = Buffer.alloc(size);
				let offset = 0;
				while (offset < size) {
					const n = await lib.read(archive, out.subarray(offset), size - offset);
					check(n);
					if (!n) throw new Error('Неполная запись: ' + name);
					offset += n;
				}
				const end = await lib.read(archive, Buffer.alloc(1), 1);
				check(end);
				if (end !== 0) throw new Error('Расходится размер записи: ' + name);
				return out;
			});
		}
	} finally {
		lib.free(archive);
		// libarchive retains the input pointer until free; keep the backing Buffer reachable.
		void data.byteLength;
	}
}
