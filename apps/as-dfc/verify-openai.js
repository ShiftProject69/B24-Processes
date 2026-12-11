import assert from 'node:assert/strict';
import { classifyPackage } from './classify.js';
import { attachments, fixtures, fixtureOpenAI } from './fixtures/openai.js';

const result = await classifyPackage(attachments, fixtureOpenAI);
console.log('Оригинальных страниц:', result.originalPages, 'Единиц по тарифу:', result.units);
console.table(result.files.map((file, index) => ({
	file: fixtures[index].name, pages: file.originalPages, units: file.units,
	documents: file.documents.map(doc => doc.kind + '=' + doc.units).join(', ')
})));
assert.deepEqual(result.files.map(file => file.units), fixtures.map(file => file.units));
assert.equal(result.units, 9);
