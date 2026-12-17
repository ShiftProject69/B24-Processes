import { createHash } from 'node:crypto';
import { verifyDatabase } from './database.js';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { buildInventory } from './inventory.js';
import { createReports, readReportCalculation } from './reports.js';
import { restartStore } from './restart-store.js';
import { createJobStore } from './jobs.js';
import { createProcessingQueue } from './processing-queue.js';
import { stageId, statusField, nextStage } from './queue.js';
import { manualStage, states } from './processing-status.js';
import { sourceField, archiveField, documentField } from './upload.js';
import { reportField, unitsField } from './publish.js';
import { invoice, invoiceDoc, answer } from './fixtures/classification.js';
import { cleanupExpired } from './cleanup.js';

const pg = new PGlite();
const sql = async (statement, args) => {
	const result = await pg.query(statement, args);
	return { ...result, rowCount:result.affectedRows };
};
// One in-memory session. Explicitly release its locks where pg.Pool would close a socket.
const pool = { query:sql, async connect() {
	return { query:sql, on() {}, release() { void pg.query('SELECT pg_advisory_unlock_all()'); } };
} };
before(async () => {
	await pg.exec('CREATE SCHEMA as_dfc; CREATE ROLE as_dfc_app;');
	for (const name of ['001_progress','002_diagnostics','003_restart']) {
		await pg.exec(await readFile(new URL('./migrations/' + name + '.sql', import.meta.url), 'utf8'));
	}
});
beforeEach(() => pg.exec('DELETE FROM as_dfc.jobs'));
after(() => pg.close());
const state = async () => (await sql('SELECT * FROM as_dfc.jobs')).rows[0];
const count = async () => (await sql('SELECT count(distinct document_id)::int AS n FROM as_dfc.classifications')).rows[0].n;
const due = () => sql("UPDATE as_dfc.jobs SET next_retry_at=now()-interval '1 second' WHERE next_retry_at IS NOT NULL");
const ref = id => ({ id, urlMachine:'/files/' + id });
const manualCount = 'ufCrm233_1747056618';
function fixture(size = 24) {
	const card = { id:7, categoryId:395, stageId, [statusField]:10323, createdTime:'2026-12-11T03:00:00Z',
		[sourceField]:Array.from({ length:size }, (_,i) => ref(i+1)), [documentField]:[], [archiveField]:[],
		[reportField]:[], [unitsField]:null, [manualCount]:71 };
	const files = new Map(card[sourceField].map(({ id }) => [id, { name:'invoice-'+id+'.pdf', data:invoice }]));
	const writes = [], errors = [], hooks = {};
	let number = 100, requests = 0, offline = false;
	const client = { async DoRequest(method, { id, fields }) {
		assert.equal(id, 7);
		if (offline) throw new Error('offline');
		if (method === 'crm.item.get') return { result:{ item:structuredClone(card) } };
		assert.equal(method, 'crm.item.update');
		assert.ok(!Object.hasOwn(fields, sourceField) && !Object.hasOwn(fields, manualCount));
		for (const [key, value] of Object.entries(fields)) {
			if (Array.isArray(value) && value.length) {
				const [name, encoded] = value.at(-1);
				files.set(++number, { name, data:Buffer.from(encoded,'base64') });
				card[key] = [...value.slice(0,-1).map(f => ref(f.id)),ref(number)];
			} else card[key] = value;
		}
		writes.push(fields);
		await hooks.write?.(fields);
		return { result:{ item:structuredClone(card) } };
	} };
	const jobs = createJobStore(pool);
	function queue() {
		return createProcessingQueue({ client, jobs, write:true, portalUrl:'https://test.invalid', reconcileDelayMs:0,
			onError:(_,id,e) => errors.push(e),
			fetchClient: async url => {
				await hooks.download?.(requests);
				const file = files.get(Number(url.pathname.split('/').pop()));
				return new Response(file.data, { headers:{'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(file.name)} });
			}, classification:{ model:'fixture', createResponse:async () => {
				requests++;
				await hooks.request?.(requests);
				return answer({ documents:[invoiceDoc], issues:[] });
			} }
		});
	}
	async function run(poll = false) {
		const q = queue();
		if (poll) await q.poll(); else await q.enqueue(7);
		await q.whenIdle();
	}
	return { card, files, jobs, queue, writes, hooks, errors, run, calls:() => requests,
		disconnect() { offline = true; }, reconnect() { offline = false; } };
}
async function pause(f) {
	f.card.stageId = manualStage;
	await f.run();
	assert.equal(f.card.ufCrm233DfcStatus, states.review, f.errors.at(-1)?.message);
	assert.equal((await state()).review_phase,'paused');
}
function fingerprints(f) {
	return f.card[sourceField].map(({ id }) => [id,createHash('sha256').update(f.files.get(id).data).digest('hex')]);
}

async function verifyReports(f) {
	const inventory = await buildInventory(f.card[sourceField].map(({ id }) => ({ id, ...f.files.get(id) })));
	const [xlsx,pdf] = f.card[reportField].map(({ id }) => f.files.get(id).data);
	const result = await readReportCalculation(xlsx, inventory);
	assert.equal(result.units, f.card[unitsField]);
	assert.equal(result.files.length, inventory.length);
	const restored = await createReports(result,new Date(f.card.createdTime));
	assert.ok(restored.pdf.equals(pdf));
}
async function complete(f) {
	await f.run();
	assert.equal(f.card.stageId,nextStage, f.errors.at(-1)?.stack);
	assert.equal(f.card[unitsField],2*f.card[sourceField].length);
	assert.equal(f.card[reportField].length,2);
	assert.equal(f.card[manualCount],71);
}

test('1. Повторные БП при каждом обновлении и десять дублей не создают второй расчёт', async () => {
	const f = fixture();
	const q = f.queue();
	f.hooks.write = async fields => { if (fields.ufCrm233DfcStatus) await q.enqueue(7); };
	f.hooks.request = async n => { if (n === 2) for (let i=0;i<10;i++) await q.enqueue(7); };
	await q.enqueue(7);
	await q.whenIdle();
	assert.equal(f.card.stageId,nextStage,f.errors.at(-1)?.stack);
	const saved = f.writes.length;
	await Promise.all([q.enqueue(7),q.enqueue(7)]);
	await q.whenIdle();
	await f.run(true);
	assert.equal(f.calls(),24);
	assert.equal(f.writes.length,saved);
	assert.equal(f.card[documentField].length,24);
});

test('2 и 7. Ручная стадия во время седьмого запроса исключает сохранение позднего ответа', async () => {
	const f = fixture();
	f.hooks.request = async n => {
		if (n===7) { f.card.stageId = manualStage; await f.jobs.accept(7); }
	};
	await f.run();
	assert.equal(f.calls(),7);
	assert.equal(await count(),6);
	assert.equal(f.card.ufCrm233DfcStatus,states.review, f.errors.at(-1)?.stack);
	assert.ok(!f.card.ufCrm233DfcNextRetry);
	assert.equal(f.card[reportField].length,0);
	assert.equal(f.card[unitsField],null);
	await f.run(true);
	assert.equal(f.calls(),7);
});

test('3 и 4. Правки на ручной стадии, возврат, новая опись и ровно один пересчёт', async () => {
	const f = fixture();
	await complete(f);
	const old = await state();
	await pause(f);
	const before = f.writes.length;
	f.files.set(80,{ name:'replacement.pdf', data:Buffer.concat([invoice,Buffer.from('\n')]) });
	f.card[sourceField].splice(2,1);
	await f.run();
	f.card[sourceField].push(ref(80));
	await f.run();
	f.card[sourceField].reverse();
	await f.run();
	assert.equal(f.writes.length,before);
	assert.equal(f.calls(),24);
	const input = structuredClone(f.card[sourceField]);
	const hashes = fingerprints(f);
	f.card.stageId = stageId;
	f.card[statusField] = null;
	await f.run();
	assert.equal(f.card[reportField].length,2);
	f.card[statusField] = 10323;
	await complete(f);
	await f.run();
	assert.notEqual((await state()).id,old.id);
	assert.equal(f.calls(),48);
	await verifyReports(f);
	assert.equal(await count(),24);
	assert.deepEqual(f.card[sourceField],input);
	assert.deepEqual(fingerprints(f),hashes);
	assert.equal(f.card[documentField].length,24);
	assert.equal(f.card[archiveField].length,1);
});

test('5. Обрыв после очистки ZIP и потеря ответа при удалении рапортов', async () => {
	const f = fixture(2);
	const original = fingerprints(f);
	await complete(f);
	await pause(f);
	f.card.stageId = stageId;
	f.hooks.write = fields => {
		if (fields[reportField]?.length===0) throw new Error('lost');
		if (fields[archiveField]?.length===0) f.disconnect();
	};
	await f.run();
	assert.equal(f.card[archiveField].length,0,f.errors.at(-1)?.stack);
	assert.equal(f.card[documentField].length,2);
	assert.deepEqual(fingerprints(f),original);
	f.reconnect();
	await due();
	await f.run(true);
	assert.equal(f.card.stageId,nextStage,f.errors.at(-1)?.stack);
	assert.equal(f.calls(),4);
	assert.deepEqual(fingerprints(f),original);
	assert.equal(f.writes.filter(w => w[archiveField]?.length===0).length,1);
});

test('6. Перезапуск после десяти результатов нового расчёта продолжает оставшиеся 14', async () => {
	const f = fixture();
	await complete(f);
	await pause(f);
	f.card.stageId = stageId;
	f.hooks.download = n => { if (n===34) throw Object.assign(new Error('timeout'),{status:503}); };
	await f.run();
	assert.equal(await count(),10,f.errors.at(-1)?.stack);
	const retry = (await state()).next_retry_at;
	await f.run();
	assert.deepEqual((await state()).next_retry_at,retry);
	assert.equal(f.calls(),34);
	f.hooks.download = undefined;
	await due();
	await f.run(true);
	assert.equal(f.card.stageId,nextStage,f.errors.at(-1)?.stack);
	assert.equal(f.calls(),34+14);
	await verifyReports(f);
	assert.equal(f.writes.filter(w => w[archiveField]?.length===0).length,1);
});

test('Возврат через четыре дня после очистки БД заменяет четыре поля один раз, даже после обрыва', async () => {
	const f = fixture(2);
	await complete(f);
	await pause(f);
	await sql("UPDATE as_dfc.jobs SET last_progress_at=now()-interval '4 days'");
	await cleanupExpired(pool);
	assert.equal(await state(),undefined);
	assert.equal(await count(),0);
	const old = structuredClone(f.card);
	f.files.set(80,{ name:'replacement.pdf', data:Buffer.concat([invoice,Buffer.from('\n')]) });
	f.card[sourceField] = [ref(80)];
	const original = fingerprints(f);
	f.writes.length = 0;
	f.card.stageId = stageId;
	f.card[statusField] = null;
	await f.run();
	assert.equal((await state()).review_phase,'clearing');
	assert.equal(f.card.ufCrm233DfcStatus,states.waiting);
	for (const key of [archiveField,documentField,reportField,unitsField]) assert.deepEqual(f.card[key],old[key]);
	f.card[statusField] = 10323;
	f.hooks.write = fields => {
		if (fields[reportField]?.length === 0) f.disconnect();
	};
	await f.run();
	assert.equal((await state()).review_phase,'clearing');
	assert.deepEqual(f.card[reportField],[]);
	assert.equal(f.calls(),2);
	f.reconnect();
	await due();
	await f.run(true);
	assert.equal(f.card.stageId,nextStage,f.errors.at(-1)?.stack);
	await f.run();
	assert.equal(f.calls(),3);
	assert.equal(f.card[unitsField],2);
	assert.equal(f.card[manualCount],71);
	assert.equal(f.writes.filter(w => w[unitsField] === '').length,1);
	for (const key of [archiveField,documentField,reportField]) {
		assert.equal(f.writes.filter(w => w[key]?.length === 0).length,1);
		assert.equal(f.card[key].length,key === reportField ? 2 : 1);
		assert.ok(f.card[key].every(file => !old[key].some(prev => prev.id === file.id)));
	}
	assert.deepEqual(fingerprints(f),original);
	await verifyReports(f);
});

test('Возврат без выходных файлов через четыре дня до часовой очистки', async () => {
	const f = fixture(1);
	await pause(f);
	const old = await state();
	await sql("UPDATE as_dfc.jobs SET last_progress_at=now()-interval '4 days'");
	f.card.stageId = stageId;
	await complete(f);
	assert.notEqual((await state()).id,old.id);
	assert.equal(f.calls(),1);
});

test('Правка на ручной стадии после очистки БД: повреждённый архив сохраняет результаты до замены', async () => {
	const f = fixture(1);
	await complete(f);
	await pause(f);
	await sql("UPDATE as_dfc.jobs SET last_progress_at=now()-interval '4 days'");
	await cleanupExpired(pool);
	const old = structuredClone(f.card);
	f.files.set(2,{ name:'invalid.zip', data:Buffer.from('bad') });
	f.card[sourceField] = [ref(2)];
	await f.run();
	assert.equal((await state()).review_phase,'paused');
	f.card.stageId = stageId;
	await f.run();
	assert.equal(f.card.stageId,manualStage);
	assert.equal(f.calls(),1);
	for (const key of [archiveField,documentField,reportField,unitsField]) assert.deepEqual(f.card[key],old[key]);
	f.card[sourceField] = [ref(1)];
	f.card.stageId = stageId;
	await complete(f);
	assert.equal(f.calls(),2);
	assert.notDeepEqual(f.card[archiveField],old[archiveField]);
});

test('Одни старые результаты без статуса ручной проверки не разрешают очистку', async () => {
	const f = fixture(1);
	f.card[archiveField] = [ref(999)];
	await f.run();
	assert.equal((await state()).error_code,'OUTPUT_CONFLICT');
	assert.equal(f.card.stageId,manualStage);
	assert.deepEqual(f.card[archiveField],[ref(999)]);
	assert.equal(f.calls(),0);
});

test('Совпадение ID с первичным пакетом блокирует очистку до и после истечения срока', async () => {
	const f = fixture(2);
	await complete(f);
	await pause(f);
	f.card.stageId = stageId;
	f.card[documentField].push(ref(1));
	const original = structuredClone(f.card[documentField]);
	await f.run();
	assert.equal(f.card.stageId,manualStage);
	assert.equal((await state()).error_code,'OUTPUT_CONFLICT');
	assert.deepEqual(f.card[documentField],original);
	assert.equal(f.card[reportField].length,2);
	await sql("UPDATE as_dfc.jobs SET last_progress_at=now()-interval '73 hours'");
	await cleanupExpired(pool);
	assert.equal(await state(),undefined);
	f.card.stageId = stageId;
	await f.run();
	assert.equal(f.card.stageId,manualStage);
	assert.equal((await state()).error_stage,'RESET');
	assert.deepEqual(f.card[documentField],original);
	assert.equal(f.calls(),2);
});

test('5. После потери ответа на первую новую загрузку ZIP сохраняется ровно один раз', async () => {
	const f = fixture(2);
	const original = fingerprints(f);
	await complete(f);
	await pause(f);
	f.card.stageId = stageId;
	f.hooks.write = fields => {
		if (fields[archiveField]?.length === 1) f.disconnect();
	};
	await f.run();
	assert.equal((await state()).review_phase,'running');
	const newArchive = structuredClone(f.card[archiveField]);
	assert.equal(newArchive.length,1);
	assert.deepEqual(fingerprints(f),original);
	f.reconnect();
	await due();
	await f.run(true);
	assert.equal(f.card.stageId,nextStage, f.errors.at(-1)?.stack);
	assert.deepEqual(f.card[archiveField],newArchive);
	assert.equal(f.calls(),4);
	assert.deepEqual(fingerprints(f),original);
});

test('7. Запоздалое сохранение по прежнему ID после возврата исключено', async () => {
	const f = fixture(2);
	await complete(f);
	const old = await state();
	await pause(f);
	f.card.stageId = stageId;
	await complete(f);
	const current = await state();
	assert.notEqual(current.id, old.id);
	const stale = restartStore({ query:sql },old,assert.fail,() => true);
	await assert.rejects(stale.assertCurrent(),/Задание заменено/);
	assert.deepEqual(await state(),current);
});

test('Сервер остановил обработку из-за повреждённого ZIP, замена разрешена после возврата', async () => {
	const f = fixture(1);
	f.files.set(1,{ name:'invalid.zip', data:Buffer.from('bad') });
	await f.run();
	assert.equal(f.card.stageId,manualStage,f.errors.at(-1)?.stack);
	assert.equal(f.card.ufCrm233DfcStatus,states.review);
	assert.match(f.card.ufCrm233DfcIssue,/архив/);
	const messages=f.writes.length;
	await f.run();
	assert.equal(f.writes.length,messages);
	f.files.set(2,{ name:'ok.pdf',data:invoice });
	f.card[sourceField]=[ref(2)];
	f.card.stageId=stageId;
	await complete(f);
	assert.equal(f.calls(),1);
});

test('Быстрый незамеченный возврат с другим комплектом блокирует публикацию', async () => {
	const f=fixture(2);
	f.hooks.request = () => {
		f.card.stageId = manualStage;
		f.card[sourceField].reverse();
		f.card.stageId = stageId;
	};
	await f.run();
	assert.equal(f.calls(),1);
	assert.equal(await count(),0);
	assert.equal(f.card[unitsField],null);
	await due();
	await f.run(true);
	assert.equal(f.card.stageId,manualStage);
	assert.equal(f.calls(),1);
});

test('Повтор ожидания не порождает циклическую запись и сохраняет дату повтора', async () => {
	const f = fixture(1);
	f.card[statusField] = null;
	await f.run();
	await f.run();
	assert.equal(f.writes.length,1);
	assert.equal(f.calls(),0);
	f.card[statusField] = 10323;
	f.hooks.request = () => { throw Object.assign(new Error('retry'),{status:503}); };
	await f.run();
	const retry = (await state()).next_retry_at;
	assert.ok(retry);
	await f.run();
	assert.deepEqual((await state()).next_retry_at,retry);
	await pause(f);
	assert.equal((await state()).next_retry_at,null);
	assert.equal(f.calls(),1);
});

test('Проверка всех 50 полей и прав после трёх миграций', async () => {
	class MemoryClient {
		async connect() { await pg.exec('GRANT USAGE ON SCHEMA as_dfc TO as_dfc_app; SET ROLE as_dfc_app'); }
		query(statement, args) { return sql(statement,args); }
		async end() { await pg.exec('RESET ROLE'); }
	}
	await verifyDatabase('postgresql://as_dfc_app:test@127.0.0.1/shift_automation',MemoryClient);
	const { rows:[row] } = await sql("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema='as_dfc'");
	assert.equal(row.n,50);
});

test('Запоздалый ответ после замены задания не попадает в карточку или базу', async () => {
	const f = fixture(2);
	let snapshot;
	f.hooks.request = async () => {
		// Simulate a detached worker receiving an answer after another session replaced the job.
		await pg.exec('DELETE FROM as_dfc.jobs; INSERT INTO as_dfc.jobs(card_id) VALUES(7)');
		snapshot = structuredClone(f.card);
	};
	await f.run();
	assert.equal(f.calls(),1);
	assert.equal(await count(),0);
	assert.deepEqual(f.card,snapshot);
	assert.equal((await state()).status,'waiting');
});

test('Пустой первичный пакет после возврата сохраняет старые рапорты и файлы', async () => {
	const f = fixture(2);
	await complete(f);
	await pause(f);
	const old = structuredClone(f.card);
	f.card.stageId = stageId;
	f.card[sourceField] = [];
	await f.run();
	assert.equal(f.card.stageId,manualStage);
	for (const key of [archiveField,documentField,reportField,unitsField,manualCount]) assert.deepEqual(f.card[key],old[key]);
	assert.equal(f.calls(),2);
});

test('SHIFT: исключаем только ID анкеты, сохраняем одноимённый документ и повторяем расчёт после правки', async () => {
	const f = fixture(2);
	f.card.ufCrm233ShiftIntakeJournal = JSON.stringify({ receipts:{ pdf:'2', client:1 } });
	// No download is possible for the excluded file. Its name must not affect selection.
	f.files.set(2, { name:'invoice-1.pdf', get data() { throw new Error('Скачана анкета'); } });
	await f.run();
	assert.equal(f.card.stageId, nextStage, f.errors.at(-1)?.stack);
	assert.equal(f.calls(), 1);
	assert.equal(f.card[unitsField], 2);
	assert.deepEqual(f.card[sourceField], [ref(1), ref(2)]);
	assert.equal(f.card[documentField].length, 1);
	assert.equal((await state()).source_hash, createHash('sha256').update('["1"]').digest('hex'));
	assert.deepEqual((await sql('SELECT source_file_id::text AS id FROM as_dfc.documents')).rows, [{ id:'1' }]);
	await pause(f);
	f.files.set(3, { name:'replacement.pdf', data:invoice });
	f.card[sourceField] = [ref(2), ref(3)];
	f.card.stageId = stageId;
	await f.run();
	assert.equal(f.card.stageId, nextStage, f.errors.at(-1)?.stack);
	assert.equal(f.calls(), 2);
	assert.deepEqual(f.card[sourceField], [ref(2), ref(3)]);
	assert.deepEqual((await sql('SELECT source_file_id::text AS id FROM as_dfc.documents')).rows, [{ id:'3' }]);
});

test('SHIFT: только анкета или испорченный журнал — ручная проверка до очистки и вызова ИИ', async () => {
	for (const [journal, code] of [
		['{"receipts":{"pdf":1}}', 'EMPTY_SOURCE'], ['{', 'SHIFT_JOURNAL_INVALID'],
		['{"receipts":{}}', 'SHIFT_JOURNAL_INVALID'], ['{"receipts":{"pdf":1,"client":"1"}}', 'SHIFT_JOURNAL_INVALID']
	]) {
		await sql('DELETE FROM as_dfc.jobs');
		const f = fixture(1);
		f.card.ufCrm233ShiftIntakeJournal = journal;
		f.card.ufCrm233DfcStatus = states.review;
		f.card[unitsField] = 9;
		await f.run();
		assert.equal((await state()).error_code, code);
		assert.equal(f.card.stageId, manualStage);
		assert.equal(f.calls(), 0);
		assert.equal(f.card[unitsField], 9);
		assert.deepEqual(f.card[sourceField], [ref(1)]);
	}
});
