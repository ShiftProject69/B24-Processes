import { expandMessageRtf, rtfText } from './rtf.js';
import PostalMime from 'postal-mime';
import msgReader from '@kenjiuno/msgreader';
import { convert } from 'html-to-text';

function htmlBody(html) {
	if (!html) return '';
	return convert(html, { wordwrap:false, limits:{ maxInputLength:html.length },
		selectors:[{selector:'a',options:{ignoreHref:true}}, {selector:'img',format:'skip'}] });
}

export async function readMail(data, path) {
	if (/\.msg$/i.test(path)) {
		const reader = new msgReader.default(data.buffer.slice(data.byteOffset, data.byteOffset + data.length));
		const message = reader.getFileData();
		if (message.error || message.dataType !== 'msg') throw new Error('Некорректное письмо MSG');
		let html = message.bodyHtml;
		if (!html && !message.body?.trim() && message.html) {
			const codepage = message.internetCodepage || message.messageCodepage;
			const encoding = { 65001:'utf-8', 1200:'utf-16le', 1201:'utf-16be' }[codepage];
			html = new TextDecoder(encoding || (codepage ? 'windows-' + codepage : 'utf-8'), {fatal:true}).decode(message.html);
		}
		let body = message.body?.trim() ? message.body : htmlBody(html);
		if (!body.trim() && message.compressedRtf?.length) {
			body = (await rtfText(expandMessageRtf(message.compressedRtf))).replace(/\r?\n$/, '');
			if (!body.trim()) throw new Error('Не удалось извлечь текст письма RTF');
		}
		return { body, attachments:(message.attachments || []).map((part, index) => {
			const attachment = reader.getAttachment(index);
			if (!attachment?.content) throw new Error('Нет данных вложения MSG');
			return { name:attachment.fileName || part.fileNameShort || 'attachment', data:Buffer.from(attachment.content) };
		}) };
	}
	const message = await PostalMime.parse(data, { forceRfc822Attachments:true, maxNestingDepth:64 });
	if (!message.headers?.length) throw new Error('Отсутствуют заголовки EML');
	const body = message.text?.trim() ? message.text : htmlBody(message.html);
	return { body, attachments:message.attachments.map(part => ({
		name:part.filename || ('attachment' + (part.mimeType === 'message/rfc822' ? '.eml' : '')),
		data:Buffer.from(part.content)
	})) };
}
