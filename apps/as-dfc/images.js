import sharp from 'sharp';
import { inventoryByteLimit } from './inventory.js';

// Only hand known raster containers to a decoder. Client names and extensions are optional.
export function imageFormat(data) {
	const signature = data.subarray(0, 4).toString('hex');
	if (signature.startsWith('ffd8ff')) return 'jpeg';
	if (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'png';
	if (['49492a00','4d4d002a','49492b00','4d4d002b'].includes(signature)) return 'tiff';
	if (data.toString('ascii', 4, 8) === 'ftyp' &&
		['heic','heix','hevc','hevx','mif1','msf1'].includes(data.toString('ascii', 8, 12))) return 'heif';
	return null;
}

export async function prepareImages(data, format) {
	const images = [];
	let outputBytes = 0;
	const limitInputPixels = Math.floor(inventoryByteLimit / 4);
	async function append(image) {
		// Strip source metadata and flatten transparent paper before passing pixels to the model.
		const pipeline = image.autoOrient().flatten({ background: 'white' }).toColourspace('srgb');
		const photo = format === 'jpeg' || format === 'heif';
		const bytes = await (photo ? pipeline.jpeg({ quality: 95 }) : pipeline.png()).toBuffer();
		outputBytes += bytes.length;
		if (outputBytes > inventoryByteLimit) throw new Error('Превышен лимит байтов подготовленных страниц');
		images.push({ bytes, mime: photo ? 'image/jpeg' : 'image/png' });
	}

	if (format === 'heif') {
		const { default: heic } = await import('heic-decode');
		const frames = await heic.all({ buffer: data });
		try {
			if (!frames.length || frames.length > 1500) throw new Error('Недопустимое число изображений HEIF');
			for (const frame of frames) {
				if (frame.width * frame.height > limitInputPixels) throw new Error('Превышен размер изображения HEIF');
				const { data: rgba, width, height } = await frame.decode();
				await append(sharp(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), {
					raw: { width, height, channels: 4 }, limitInputPixels
				}));
			}
		} finally {
			frames.dispose();
		}
	} else {
		const options = { limitInputPixels, failOn: 'warning' };
		const meta = await sharp(data, options).metadata();
		const count = format === 'tiff' ? meta.pages ?? 1 : 1;
		if (count > 1500) throw new Error('Превышено число изображений в одном запросе');
		for (let page = 0; page < count; page++) {
			await append(sharp(data, { ...options, page, pages: 1 }));
		}
	}
	return { kind: 'images', images, originalPages: images.length };
}

// Local batching targets, not provider limits. Always include a neighbouring
// page when available: otherwise an invoice boundary cannot be reconciled.
export function* imageRanges(images) {
	const pageTarget = 32;
	const byteTarget = 32 * 1024 * 1024;
	let start = 0;
	while (start < images.length) {
		let end = start, size = 0;
		while (end < images.length && end - start < pageTarget) {
			const bytes = images[end].bytes.length;
			if (end - start >= 2 && size + bytes > byteTarget) break;
			size += bytes;
			end++;
		}
		yield { start, length: end - start, images: images.slice(start, end) };
		if (end === images.length) return;
		start = end - 1;
	}
}
