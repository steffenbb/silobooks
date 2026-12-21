import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.DATA_DIR ??= mkdtempSync(join(tmpdir(), 'bh-test-'));

const { chunkChapters, maxOutputTokens, NARRATOR, CHUNK_MAX, MAX_OUTPUT_TOKENS } = await import('../src/tts/text.ts');
const { buildRequest, parseOutputLine, chunkKey, batchPrices, estimateUsd, tooLong, geminiLine } = await import('../src/tts/gemini.ts');
const { parseVolume, parseCopyrightList, roman, chapterName } = await import('../src/tts/sources/adl.ts');
const { danishFreeEntries, parseBook, people } = await import('../src/tts/sources/gutenberg.ts');
const { toPcm, writePart, stitchParts } = await import('../src/tts/audio.ts');

const para = (n: number, word = 'ord') => Array.from({ length: n }, (_, i) => `${word}${i}`).join(' ') + '.';

test('chunks stay under the size limit, keep order and hold at most two speakers', () => {
  const segments = [
    ...Array.from({ length: 30 }, () => ({ text: para(120) })),
    { speaker: 'Erik', text: 'Hvor er du?' },
    { speaker: 'Ella', text: 'Her.' },
    { speaker: 'Emil', text: 'Og jeg.' },
    { speaker: 'Erik', text: para(1200) },
  ];
  const chunks = chunkChapters([{ title: 'Et', segments }]);
  const flat = chunks.flatMap((c) => c.segments.map((s) => s.text)).join(' ');
  assert.equal(flat.replace(/\s+/g, ' '), segments.map((s) => s.text).join(' ').replace(/\s+/g, ' '));
  for (const c of chunks) {
    assert.ok(c.chars <= CHUNK_MAX + 1, `chunk of ${c.chars}`);
    assert.ok(new Set(c.segments.map((s) => s.speaker ?? NARRATOR)).size <= 2);
  }
  assert.deepEqual(chunks.map((c) => c.seq), chunks.map((_, i) => i));
});

test('a single huge paragraph is split at sentences', () => {
  const text = Array.from({ length: 400 }, (_, i) => `Dette er sætning nummer ${i}, som er ret lang.`).join(' ');
  const chunks = chunkChapters([{ title: 'x', segments: [{ text }] }]);
  assert.ok(chunks.length > 3);
  for (const c of chunks) assert.ok(c.chars <= CHUNK_MAX + 1 && /\.$/.test(c.segments.at(-1)!.text));
});

test('requests follow the TTS schema rules', () => {
  const solo = buildRequest('adl:x:1', { chapter: 0, seq: 0, chars: 4000, segments: [{ text: 'Det var en mørk nat.' }] });
  const p = solo.contents[0]!.parts[0]!;
  assert.equal(p.text, 'Det var en mørk nat.'); // verbatim, no directions in the text
  assert.ok(p.speechMetadata.style && !p.speechMetadata.speaker);
  assert.ok((solo.generationConfig.speechConfig as { voiceConfig?: unknown }).voiceConfig);
  assert.deepEqual(solo.generationConfig.responseModalities, ['AUDIO']);
  assert.ok(!('maxOutputTokens' in solo.generationConfig)); // Vertex refuses it for this model
  assert.equal(solo.labels.bh_chunk, chunkKey('adl:x:1', 0, 0));

  const duo = buildRequest('adl:x:1', { chapter: 1, seq: 2, chars: 30, segments: [{ speaker: 'Erik', text: 'Hej.' }, { text: 'sagde han.' }] });
  const cfg = duo.generationConfig.speechConfig as { multiSpeakerVoiceConfig: { speakerVoiceConfigs: { speaker: string; voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } }[] } };
  const speakers = cfg.multiSpeakerVoiceConfig.speakerVoiceConfigs;
  assert.deepEqual(speakers.map((s) => s.speaker), ['Erik', NARRATOR]);
  assert.notEqual(speakers[0]!.voiceConfig.prebuiltVoiceConfig.voiceName, speakers[1]!.voiceConfig.prebuiltVoiceConfig.voiceName);
  assert.deepEqual(duo.contents[0]!.parts.map((x) => x.speechMetadata.speaker), ['Erik', NARRATOR]);
  // The same character keeps the same voice in every request of the book.
  const again = buildRequest('adl:x:1', { chapter: 5, seq: 0, chars: 10, segments: [{ speaker: 'Erik', text: 'Ja.' }, { speaker: 'Ella', text: 'Nej.' }] });
  const v = (r: typeof again, who: string) => (r.generationConfig.speechConfig as typeof cfg).multiSpeakerVoiceConfig.speakerVoiceConfigs.find((s) => s.speaker === who)!.voiceConfig.prebuiltVoiceConfig.voiceName;
  assert.equal(v(again, 'Erik'), v(duo, 'Erik'));
  assert.throws(() => buildRequest('w', { chapter: 0, seq: 0, chars: 9, segments: [{ speaker: 'A', text: 'a' }, { speaker: 'B', text: 'b' }, { text: 'c' }] }));
});

test('runaway audio is caught by its length', () => {
  assert.equal(tooLong(290, 4000), false);
  assert.equal(tooLong(900, 4000), true);
  assert.equal(tooLong(20, 10), false);
});

test('output tokens follow the expected duration and never pass the cap', () => {
  assert.ok(maxOutputTokens(100) < maxOutputTokens(4000));
  assert.equal(maxOutputTokens(10_000_000), MAX_OUTPUT_TOKENS);
  assert.ok(maxOutputTokens(4500) <= MAX_OUTPUT_TOKENS);
});

test('batch prices double from 2027', () => {
  assert.deepEqual(batchPrices(Date.UTC(2026, 11, 20)), { input: 0.25, output: 4.5 });
  assert.deepEqual(batchPrices(Date.UTC(2027, 0, 2)), { input: 0.5, output: 9 });
  // Vertex AI online (the fallback) costs twice the batch price.
  assert.deepEqual(batchPrices(Date.UTC(2026, 11, 20), true), { input: 0.5, output: 9 });
  const hour = 15 * 3600; // one hour of audio at the measured narrator speed
  assert.ok(Math.abs(estimateUsd(hour, Date.UTC(2026, 11, 20)) - 0.405) < 0.02);
});

const wav = (samples: number[], rate = 24000) => {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => data.writeInt16LE(v, i * 2));
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
};

test('WAV output is unwrapped to PCM; raw L16 is byte-swapped', () => {
  const { pcm, rate } = toPcm(wav([1, -2, 3]), 'audio/wav');
  assert.equal(rate, 24000);
  assert.deepEqual([pcm.readInt16LE(0), pcm.readInt16LE(2), pcm.readInt16LE(4)], [1, -2, 3]);
  const be = Buffer.from([0x00, 0x05]);
  assert.equal(toPcm(be, 'audio/l16;rate=24000').pcm.readInt16LE(0), 5);
});

test('batch output lines map back to chunks and report usage', () => {
  const req = buildRequest('w', { chapter: 0, seq: 3, chars: 5, segments: [{ text: 'Hej.' }] });
  const ok = parseOutputLine(JSON.stringify({ request: req, response: { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/wav', data: wav([0, 0]).toString('base64') } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 50 } } }));
  assert.equal(ok.key, chunkKey('w', 0, 3));
  assert.equal(ok.error, null);
  assert.equal(ok.outputTokens, 50);
  const bad = parseOutputLine(JSON.stringify({ request: req, status: 'RESOURCE_EXHAUSTED' }));
  assert.ok(bad.error);
  const cut = parseOutputLine(JSON.stringify({ request: req, response: { candidates: [{ content: { parts: [{ inlineData: { data: 'AAAA' } }] }, finishReason: 'MAX_TOKENS' }] } }));
  assert.match(cut.error!, /maxOutputTokens/);
});

const TEI = `<?xml version="1.0"?><TEI><teiHeader><bibl xml:id="biblid1"><title>BRØDRE</title></bibl><bibl xml:id="biblid2"><title>EN ROMAN</title></bibl><bibl xml:id="biblid3"><title>ET DIGT</title></bibl><date>1920</date></teiHeader>
<text><body>
<div xml:id="w1" decls="#biblid1"><head>BRØDRE (1890)</head><sp><speaker>ERIK.</speaker><p>Hvor er du<note>en note</note>?</p></sp><sp><speaker>FRU ELLA.</speaker><p>Her<pb n="2"/> er jeg.</p></sp><p>${para(3000)}</p></div>
<div xml:id="w2" decls="#biblid2"><head>EN ROMAN</head><div><head>I</head><p>${para(1500)}</p></div><div><head>II</head><p>${para(1500)}</p></div></div>
<div xml:id="w3" decls="#biblid3"><head>ET DIGT</head><lg><l>Første linje</l><l>anden linje.</l></lg></div>
</body></text></TEI>`;

test('ADL volumes become books: plays keep speakers, notes are dropped, small works form a collection', () => {
  const books = parseVolume(TEI, { file: 'test01.xml', author: 'Bang, Herman.', born: 1857, died: 1912, title: 'Værker. - 1920.', url: 'https://tekster.kb.dk/x' });
  const play = books.find((b) => b.title === 'Brødre')!;
  assert.equal(play.author, 'Herman Bang');
  assert.equal(play.published, 1890);
  const segs = play.chapters.flatMap((c) => c.segments);
  assert.deepEqual(segs.slice(0, 2), [{ speaker: 'Erik', text: 'Hvor er du?' }, { speaker: 'Fru Ella', text: 'Her er jeg.' }]);
  const novel = books.find((b) => b.title === 'En roman')!;
  assert.deepEqual(novel.chapters.map((c) => c.title), ['Kapitel 1', 'Kapitel 2']);
  assert.equal(novel.chapters[0]!.segments[0]!.text, 'Kapitel 1.');
  const coll = books.find((b) => b.id.endsWith(':samling'))!;
  assert.match(coll.chapters[0]!.segments.map((s) => s.text).join('\n'), /Første linje,\nanden linje\./);
  assert.equal(roman('XIV'), 14);
  assert.equal(chapterName('', 2), 'Kapitel 3');
});

test('only volumes ADL marks Free are used', () => {
  const html = `<table><tr><td>Free</td><td>Bang, Herman.</td><td>1857</td><td>1912</td><td>Tine</td><td>tekster.kb.dk/text/a</td><td>bang01val.xml</td></tr>
  <tr><td>DSL</td><td>Blixen, Karen.</td><td>1885</td><td>1962</td><td>X</td><td>tekster.kb.dk/text/b</td><td>blixen.xml</td></tr></table>`;
  assert.deepEqual(parseCopyrightList(html).map((v) => v.file), ['bang01val.xml']);
});

test('Gutenberg: only works whose people all died before the line; header and footer removed', () => {
  const csv = 'Text#,Type,Issued,Title,Language,Authors,Subjects,LoCC,Bookshelves\n' +
    '1,Text,2000,Tine,da,"Bang, Herman, 1857-1912",,,\n' +
    '2,Text,2000,Ny,da,"Nogen, A., 1900-1980",,,\n' +
    '3,Text,2000,Oversat,da,"Old, A., 1800-1850; Young, B., 1920-1999 [Translator]",,,\n' +
    '4,Text,2000,Anonym,da,,,,\n' +
    '5,Text,2000,English,en,"Bang, Herman, 1857-1912",,,\n' +
    '6,Text,2000,Stauder,da,"Brandt, G. N., 1878-1945",,SB,\n' +
    '7,Text,2000,Ludvigsbakke,da,"Bang, Herman, 1857-1912",,PT,\n';
  assert.deepEqual(danishFreeEntries(csv, 1955).map((e) => e.id), [1, 7]);
  assert.deepEqual(people('Bang, Herman, 1857-1912 [Author]'), [{ name: 'Bang, Herman', died: 1912 }]);
  const txt = 'Header\r\n*** START OF THE PROJECT GUTENBERG EBOOK TINE ***\r\n\r\nTINE\r\n\r\nAF\r\n\r\nHERMAN BANG\r\n\r\n\r\nI.\r\n\r\n' + para(900) + '\r\n\r\nII.\r\n\r\n' + para(900) + '\r\n\r\nIII.\r\n\r\n' + para(900) + '\r\n\r\n*** END OF THE PROJECT GUTENBERG EBOOK TINE ***\r\nLicense text';
  const b = parseBook(txt, { id: 1, title: 'Tine', author: 'Herman Bang', died: 1912 })!;
  assert.deepEqual(b.chapters.map((c) => c.title), ['Kapitel 1', 'Kapitel 2', 'Kapitel 3']);
  const all = b.chapters.flatMap((c) => c.segments.map((s) => s.text)).join(' ');
  assert.ok(!/Gutenberg|License|Header/i.test(all));
});

test('chapters are stitched with gaps, normalised and encoded as MP3', async () => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  } catch {
    return; // no ffmpeg here; the Docker image has it
  }
  const dir = mkdtempSync(join(tmpdir(), 'bh-audio-'));
  try {
    const tone = (sec: number) => {
      const n = 24000 * sec;
      const b = Buffer.alloc(n * 2);
      for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((i / 24000) * 2 * Math.PI * 220) * 3000), i * 2);
      return b;
    };
    const a = join(dir, 'a.ogg');
    const b = join(dir, 'b.ogg');
    await writePart(tone(2), 24000, a);
    await writePart(tone(3), 24000, b);
    const { mp3, seconds } = await stitchParts([a, b]);
    assert.ok(mp3.length > 1000);
    assert.ok(Math.abs(seconds - 5.6) < 0.25, `length ${seconds}`);
    const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', 'pipe:0', '-af', 'ebur128', '-f', 'null', '-'], { input: mp3 });
    const lufs = Number(/I:\s+(-?[\d.]+) LUFS\s*\n\s*Threshold/.exec(r.stderr.toString())?.[1]);
    assert.ok(Math.abs(lufs + 16) < 2, `loudness ${lufs} LUFS`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Gemini API batch lines carry the chunk key and keep or drop speechMetadata', () => {
  const req = buildRequest('adl:x', { chapter: 0, seq: 2, chars: 20, segments: [{ text: 'Der var engang.' }] });
  const line = JSON.parse(geminiLine(req)) as { key: string; request: { labels?: unknown; contents: { parts: { text: string; speechMetadata?: unknown }[] }[]; generationConfig: unknown } };
  assert.equal(line.key, chunkKey('adl:x', 0, 2));
  assert.equal(line.request.labels, undefined, 'the Gemini API has no labels');
  assert.ok(line.request.contents[0]!.parts[0]!.speechMetadata);
  assert.deepEqual(line.request.generationConfig, req.generationConfig);
  const bare = JSON.parse(geminiLine(req, false)) as typeof line;
  assert.deepEqual(bare.request.contents[0]!.parts, [{ text: 'Der var engang.' }]);
  // Gemini API output lines are matched by key.
  const out = parseOutputLine(JSON.stringify({ key: line.key, response: { candidates: [{ content: { parts: [{ inlineData: { data: 'AAAA', mimeType: 'audio/L16;rate=24000' } }] }, finishReason: 'STOP' }] } }));
  assert.equal(out.key, line.key);
  assert.equal(out.error, null);
  const err = parseOutputLine(JSON.stringify({ key: line.key, status: { code: 8, message: 'quota' } }));
  assert.match(err.error!, /quota/);
});
