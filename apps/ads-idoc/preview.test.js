import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFieldRules } from './preview.js';

test('iDOC keeps explicit reply terms and excludes payment or unrelated dates', () => {
	for (const [kind, evidence, answerTerm, expected] of [
		['reply', 'Prosimy o odpowiedź w ciągu miesiąca od doręczenia.', 'месяц со дня вручения', 'месяц со дня вручения'],
		['reply', null, '14 дней', null],
		['payment', 'Termin płatności', '14 дней', '-'],
		['other', 'Polisa ważna do', '15 августа', '-'],
		['absent', null, null, '-'],
		['unreadable', null, null, null]
	]) {
		const fields = { deadline: { kind, evidence, answerTerm } };
		applyFieldRules(fields);
		assert.equal(fields.term, expected);
		assert.equal(Object.hasOwn(fields, 'deadline'), false);
	}
});

test('iDOC preserves Polish spelling and withholds mixed-script or empty party names', () => {
	for (const recipient of ['Łódź ООО', 'Суд', '--', '']) {
		const fields = { sender: '  Sąd Okręgowy w Łodzi ', recipient, deadline: { kind: 'absent' } };
		applyFieldRules(fields);
		assert.equal(fields.sender, 'Sąd Okręgowy w Łodzi');
		assert.equal(fields.recipient, null);
	}
});
