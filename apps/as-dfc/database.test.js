import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDatabase } from './database.js';

const url = 'postgresql://as_dfc_app:fake-password@127.0.0.1:5432/shift_automation';

function fixture() {
	const rows = [
		['jobs', 'signal_pending review_phase previous_archives previous_documents report_ids id card_id submission_id submission_version source_hash status step error_code total_units created_at last_progress_at completed_at attempt_count failed_at error_stage error_scope error_position requires_review next_retry_at',
			'bool text _int8 _int8 _int8 uuid int8 varchar varchar text text text varchar int8 timestamptz timestamptz timestamptz int4 timestamptz varchar varchar int4 bool timestamptz'],
		['documents', 'id job_id position source_file_id sha256 file_type size_bytes zip_part archive_file_id bitrix_file_id original_pages characters calculated_pages',
			'uuid uuid int4 int8 bytea varchar int8 int4 int8 int8 int4 int8 int4'],
		['classifications', 'document_id page_from page_to document_no page_no kind currency language model prompt_version tariff_version tariff_units created_at',
			'uuid int4 int4 int4 int4 text text text varchar varchar varchar int4 timestamptz']
	].map(([name, keys, types]) => ({
		name, usable: true, readable: true, insertable: true, updatable: true, deletable: true,
		columns: Object.fromEntries(keys.split(' ').map((key, i) => [key, types.split(' ')[i]]))
	}));
	const calls = [];
	class Client {
		constructor(options) { assert.equal(options.connectionString, url); }
		async connect() { calls.push('connect'); }
		async query(sql, params) {
			assert.match(sql, /^\s*SELECT /);
			assert.deepEqual(params, [['jobs', 'documents', 'classifications']]);
			calls.push('query');
			return { rows };
		}
		async end() { calls.push('end'); }
	}
	return { Client, rows, calls };
}

test('AS:DFC проверяет метаданные за один запрос и закрывает соединение', async () => {
	const { Client, calls } = fixture();
	await verifyDatabase(url, Client);
	assert.deepEqual(calls, ['connect', 'query', 'end']);
});

test('без настройки или с внешним адресом AS:DFC не подключается', async () => {
	const { Client, calls } = fixture();
	for (const value of [undefined, 'fake-password', url.replace('127.0.0.1', 'example.org'),
		url.replace('as_dfc_app', 'postgres'), url + '?host=example.org']) {
		await assert.rejects(verifyDatabase(value, Client), /AS_DFC_DATABASE_URL/);
	}
	assert.deepEqual(calls, []);
});

test('при ошибке подключения или запроса секреты скрыты, соединение закрывается', async () => {
	for (const [phase, code, message] of [
		['connect', '28P01', /отклонил вход/], ['connect', 'ECONNREFUSED', /не удалось/],
		['query', '57014', /не удалось/]
	]) {
		const { Client, calls } = fixture();
		Client.prototype[phase] = async () => { throw Object.assign(new Error(url), { code }); };
		await assert.rejects(verifyDatabase(url, Client), error => {
			assert.match(error.message, message);
			assert.doesNotMatch(error.stack, /fake-password/);
			return true;
		});
		assert.equal(calls.at(-1), 'end');
	}
});

test('диагностика указывает недостающую таблицу, колонку или неверный тип', async () => {
	for (const [change, message] of [
		[rows => delete rows[0].columns.review_phase, /jobs.review_phase/],
		[rows => delete rows[0].columns.next_retry_at, /jobs.next_retry_at/],
		[rows => rows.pop(), /отсутствует таблица as_dfc.classifications/],
		[rows => delete rows[0].columns.status, /jobs.status.*нет колонки/],
		[rows => { rows[1].columns.sha256 = 'text'; }, /documents.sha256.*bytea/]
	]) {
		const { Client, rows } = fixture();
		change(rows);
		await assert.rejects(verifyDatabase(url, Client), message);
	}
});

test('требуются доступ к схеме и все четыре права на каждую таблицу', async () => {
	for (const [key, right] of Object.entries({
		usable: 'USAGE', readable: 'SELECT', insertable: 'INSERT', updatable: 'UPDATE', deletable: 'DELETE'
	})) {
		for (let i = 0; i < 3; i++) {
			const { Client, rows } = fixture();
			rows[i][key] = false;
			await assert.rejects(verifyDatabase(url, Client), new RegExp(right));
		}
	}
});
