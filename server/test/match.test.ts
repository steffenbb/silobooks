import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The modules open the database on import: give them a throwaway one.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'bh-test-'));
process.env.JOB_CATALOG = '0';
const { pickEdition } = await import('../src/enrich.ts');
const { parseMarcXml, pickDanish } = await import('../src/danish.ts');
const { similarity, mainTitle, normalize } = await import('../src/util.ts');

const book = { title: 'Project Hail Mary', author: 'Andy Weir', narrator: 'Ray Porter', duration: 16 * 3600 + 10 * 60 + 30 };

test('normalize and similarity ignore accents and case', () => {
  assert.equal(normalize('Café Noir'), normalize('cafe noir'));
  assert.equal(similarity('Project Hail Mary', 'project hail mary'), 1);
  assert.equal(mainTitle('Dune: Book One (Unabridged)'), mainTitle('Dune'));
});

test('pickEdition: exact runtime, title and narrator gives a match', () => {
  const r = pickEdition(book, [
    { asin: 'B0WRONG', title: 'Project Hail Mary', runtime_length_min: 400, narrators: [{ name: 'Ray Porter' }], authors: [{ name: 'Andy Weir' }] },
    { asin: 'B08G9PRS1K', title: 'Project Hail Mary', runtime_length_min: 970, narrators: [{ name: 'Ray Porter' }], authors: [{ name: 'Andy Weir' }] },
  ]);
  assert.ok(r);
  assert.equal(r.product.asin, 'B08G9PRS1K');
  assert.equal(r.status, 'matched');
});

test('pickEdition: a different narrator is only probable', () => {
  const r = pickEdition(book, [{ asin: 'X', title: 'Project Hail Mary', runtime_length_min: 970, narrators: [{ name: 'Someone Else' }], authors: [{ name: 'Andy Weir' }] }]);
  assert.equal(r?.status, 'probable');
});

test('pickEdition: runtime far off or wrong title is rejected', () => {
  assert.equal(pickEdition(book, [{ asin: 'X', title: 'Project Hail Mary', runtime_length_min: 900 }]), null);
  assert.equal(pickEdition(book, [{ asin: 'Y', title: 'The Martian', runtime_length_min: 970 }]), null);
  assert.equal(pickEdition({ ...book, duration: null }, [{ asin: 'Z', title: 'Project Hail Mary', runtime_length_min: 970 }]), null);
});

const marc = (fields: string) =>
  `<record><recordData><record xmlns="http://www.loc.gov/MARC21/slim">${fields}</record></recordData></record>`;
const df = (tag: string, subs: Record<string, string>) =>
  `<datafield tag="${tag}" ind1=" " ind2=" ">${Object.entries(subs).map(([c, v]) => `<subfield code="${c[0]}">${v}</subfield>`).join('')}</datafield>`;

const danishRecord = marc(
  df('041', { a: 'dan' }) +
    df('100', { a: 'Weir, Andy' }) +
    df('245', { a: 'Projekt Hail Mary :', b: 'roman' }) +
    df('264', { b: 'Gyldendal,', c: '©2021' }) +
    df('500', { a: 'Originaltitel: Project Hail Mary' }) +
    df('520', { a: 'En lærer vågner alene på et rumskib &amp; skal redde Jorden.' }) +
    df('650', { a: 'science fiction', '2': 'dbcsh' }) +
    df('035', { a: '(DK-870970)12345678' }),
);
const englishRecord = marc(df('041', { a: 'eng' }) + df('100', { a: 'Weir, Andy' }) + df('245', { a: 'Project Hail Mary' }));

test('parseMarcXml reads fields, subfields and entities', () => {
  const [r] = parseMarcXml(`<x>${danishRecord}</x>`);
  assert.ok(r);
  const f520 = r.fields.find((f) => f.tag === '520');
  assert.equal(f520?.subfields[0]?.[1], 'En lærer vågner alene på et rumskib & skal redde Jorden.');
});

test('pickDanish links an English book to its Danish edition via Originaltitel', () => {
  const e = pickDanish({ title: 'Project Hail Mary', author: 'Andy Weir', language: 'English' }, parseMarcXml(danishRecord + englishRecord));
  assert.ok(e);
  assert.equal(e.title, 'Projekt Hail Mary: roman');
  assert.equal(e.publisher, 'Gyldendal');
  assert.equal(e.year, '2021');
  assert.deepEqual(e.subjects, ['science fiction']);
  assert.equal(e.faust, '12345678');
});

test('pickDanish never invents a Danish edition', () => {
  assert.equal(pickDanish({ title: 'The Martian', author: 'Andy Weir', language: 'English' }, parseMarcXml(danishRecord)), null);
  assert.equal(pickDanish({ title: 'Project Hail Mary', author: 'Other Author', language: 'English' }, parseMarcXml(danishRecord)), null);
  assert.equal(pickDanish({ title: 'Project Hail Mary', author: 'Andy Weir', language: 'English' }, parseMarcXml(englishRecord)), null);
});
