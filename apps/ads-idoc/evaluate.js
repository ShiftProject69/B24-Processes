import { randomInt } from 'node:crypto';
import { loadBitrixConfig } from '../../shared/config.js';
import BitrixClient from '../../shared/bitrix/client.js';
import { recognize, documentTypes } from './preview.js';

const config = loadBitrixConfig();
const client = new BitrixClient(config);
const options = { portalUrl: config.portalUrl, key: process.env.ADS_IDOC_OPENAI_API_KEY, model: process.env.ADS_IDOC_OPENAI_MODEL };
const types = await documentTypes(client);
const stage = 'DT1290_465:SUCCESS';
const prefix = 'ufCrm303_';
const fields = { files: '1761030505791', types: '1761030362', pages: '1761030333766', term: '1761042628772', sender: '1761030263761', recipient: '1761030288517' };
const field = key => prefix + fields[key];
const catalog = new Map(types.map(t => [t.id, t.name]));
const rows = [];
let start = 0;
do {
	const page = await client.DoRequest('crm.item.list', { entityTypeId: 1290, filter: { stageId: stage },
		select: ['id', field('files')], start });
	rows.push(...page.result.items.filter(item => item[field('files')]?.length).map(item => item.id));
	start = page.next;
} while (start != null);
for (let i = rows.length - 1; i > 0; i--) {
	const j = randomInt(i + 1);
	[rows[i], rows[j]] = [rows[j], rows[i]];
}
const count = Number(process.argv[2] ?? 200);
if (!Number.isSafeInteger(count) || count < 1 || count > rows.length) {
	throw new Error('Укажите размер выборки от 1 до ' + rows.length);
}
const sample = rows.slice(0, count);
console.log(JSON.stringify({ pool: rows.length, count }));
const norm = v => String(v ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const normalizeLegalForm = value => norm(value)
	.replaceAll('spółkazograniczonąodpowiedzialnością', 'spzoo')
	.replaceAll('spółkaakcyjna', 'sa');
const absent = v => /^\s*[-–—]?\s*$/.test(String(v ?? ''));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function evaluate(ids) {
	const results = [];
	const queue = [...ids];
	const failures = {};
	const mismatches = new Map();
	async function worker() {
		while (queue.length) {
			const id = queue.shift();
			try {
				const { result: { item } } = await client.DoRequest('crm.item.get', { entityTypeId: 1290, id });
				if (item.stageId !== stage) throw new Error('stage changed');
				let ai;
				for (let attempt = 0; ; attempt++) {
					try { ai = await recognize({ ...options, item, types }); break; }
					catch (e) {
						if (attempt >= 5 || !/HTTP (429|50[0234])/.test(e.message)) throw e;
						await sleep(15000 * (attempt + 1));
					}
				}
				const manualIds = (item[field('types')] || []).map(String);
				const manualTerm = item[field('term')];
				const match = manualIds.includes(ai.typeId);
				if (!match) {
					const pair = (catalog.get(manualIds[0]) || '(иной ID / пусто)') + ' → ' + (ai.documentType || '(пусто)');
					mismatches.set(pair, (mismatches.get(pair) || 0) + 1);
				}
				results.push({ id, type: match, pages: ai.pages === Number(item[field('pages')]), termBlankBoth: absent(manualTerm) && ai.term != null && absent(ai.term),
					termManualOnly: !absent(manualTerm) && ai.term != null && absent(ai.term), termAiOnly: absent(manualTerm) && !absent(ai.term),
					termBoth: !absent(manualTerm) && !absent(ai.term), termUnreadable: ai.term == null,
					sender: !!ai.sender && norm(ai.sender) === norm(item[field('sender')]), recipient: !!ai.recipient && norm(ai.recipient) === norm(item[field('recipient')]),
					senderEquivalentForm: !!ai.sender && normalizeLegalForm(ai.sender) === normalizeLegalForm(item[field('sender')]),
					recipientEquivalentForm: !!ai.recipient && normalizeLegalForm(ai.recipient) === normalizeLegalForm(item[field('recipient')]),
					noSender: !ai.sender, noRecipient: !ai.recipient, descriptionCyrillic: /[А-Яа-яЁё]/.test(ai.description),
					input: ai.inputTokens, output: ai.outputTokens });
			} catch(e) {
				const reason = String(e.message).replace(/https?:\/\/\S+/g, '[URL]');
				failures[reason] = (failures[reason] || 0) + 1;
				console.error(JSON.stringify({ id, reason }));
			}
			const done = results.length + Object.values(failures).reduce((a,b)=>a+b,0);
			if (done % 20 === 0) console.log(JSON.stringify({done, success:results.length}));
		}
	}
	await Promise.all(Array.from({ length: 5 }, worker));
	const summary = {};
	for (const r of results) for (const [k,v] of Object.entries(r)) if(k !== 'id') summary[k] = (summary[k] || 0) + Number(v);
	console.log(JSON.stringify({success:results.length, failures, summary, commonMismatches:[...mismatches].sort((a,b)=>b[1]-a[1]).slice(0,10)}));
}

await evaluate(sample);
