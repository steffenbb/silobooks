/**
 * Mood tags per work, in Lantern Track's tag keys (its integrations/tags.py), so taste
 * learnt from films and series can pick books and the other way round, and a mood link
 * (?tags=hyggelig,jul) means the same in both apps.
 *
 * Two sources: the books' own genres (every book, cheap), and Gemini for works people
 * actually look at (by popularity, a capped number a day).
 */
import { config } from './config.ts';
import { db, kvGet, kvSet } from './db.ts';
import { errText, logger } from './log.ts';
import { sleep } from './util.ts';

const log = logger('moods');

/** Lantern Track's keys that fit books, with names for reasons and chips. Screen-only keys are left out. */
export const MOODS: Record<string, { da: string; en: string }> = {
  hyggelig: { da: 'Hyggelig', en: 'Cosy' },
  feelgood: { da: 'Feelgood', en: 'Feel-good' },
  moerk: { da: 'Mørk', en: 'Dark' },
  tankevaekkende: { da: 'Tankevækkende', en: 'Thought-provoking' },
  sandhistorie: { da: 'Sand historie', en: 'True story' },
  uhygge: { da: 'Uhygge', en: 'Horror' },
  krimi: { da: 'Krimi', en: 'Crime' },
  eventyr: { da: 'Eventyr', en: 'Adventure' },
  dyr: { da: 'Dyr', en: 'Animals' },
  musik: { da: 'Musik', en: 'Music' },
  sport: { da: 'Sport', en: 'Sport' },
  romantisk: { da: 'Romantisk', en: 'Romantic' },
  sjov: { da: 'Sjov', en: 'Funny' },
  nervepirrende: { da: 'Nervepirrende', en: 'Thrilling' },
  roerende: { da: 'Rørende', en: 'Moving' },
  inspirerende: { da: 'Inspirerende', en: 'Inspiring' },
  episk: { da: 'Episk', en: 'Epic' },
  gaadefuld: { da: 'Gådefuld', en: 'Mysterious' },
  skaev: { da: 'Skæv', en: 'Quirky' },
  melankolsk: { da: 'Melankolsk', en: 'Melancholic' },
  nostalgisk: { da: 'Nostalgisk', en: 'Nostalgic' },
  barsk: { da: 'Barsk', en: 'Gritty' },
  opvaekst: { da: 'Opvækst', en: 'Coming of age' },
  familieliv: { da: 'Familieliv', en: 'Family life' },
  venskab: { da: 'Venskab', en: 'Friendship' },
  overnaturligt: { da: 'Overnaturligt', en: 'Supernatural' },
  fremtid: { da: 'Fremtid', en: 'Future' },
  tidsrejser: { da: 'Tidsrejser', en: 'Time travel' },
  superhelte: { da: 'Superhelte', en: 'Superheroes' },
  historisk: { da: 'Historisk', en: 'Historical' },
  krig: { da: 'Krig', en: 'War' },
  kup: { da: 'Kup', en: 'Heists' },
  spioner: { da: 'Spioner', en: 'Spies' },
  natur: { da: 'Natur', en: 'Nature' },
  mad: { da: 'Mad', en: 'Food' },
  rejser: { da: 'Rejser', en: 'Travel' },
  jura: { da: 'Jura', en: 'Law' },
  hospital: { da: 'Hospital', en: 'Hospital' },
  boernevenlig: { da: 'Børnevenlig', en: 'For children' },
  voksen: { da: 'For voksne', en: 'Adult' },
  magi: { da: 'Magi', en: 'Magic' },
  monstre: { da: 'Monstre', en: 'Monsters' },
  overlevelse: { da: 'Overlevelse', en: 'Survival' },
  katastrofe: { da: 'Katastrofe', en: 'Disaster' },
  haevn: { da: 'Hævn', en: 'Revenge' },
  politik: { da: 'Politik', en: 'Politics' },
  kunst: { da: 'Kunst', en: 'Art' },
  atmosfaerisk: { da: 'Atmosfærisk', en: 'Atmospheric' },
  satirisk: { da: 'Satirisk', en: 'Satirical' },
  psykologisk: { da: 'Psykologisk', en: 'Psychological' },
  bander: { da: 'Bander', en: 'Gangs' },
  rumvaesner: { da: 'Rumvæsner', en: 'Aliens' },
  jul: { da: 'Jul', en: 'Christmas' },
};
export const isMood = (k: string) => Object.hasOwn(MOODS, k);
export const moodName = (k: string, lang: 'da' | 'en' = 'da') => MOODS[k]?.[lang] ?? k;

/** Genre words (Danish and English, as Silo and the e-book shelves spell them) and the moods they mean. */
const GENRE_MOODS: [RegExp, string[]][] = [
  [/krimi|crime|detective|mystery|mysterie|noir/i, ['krimi', 'gaadefuld']],
  [/thriller|spænding|suspense/i, ['nervepirrende']],
  [/horror|gyser|uhygge/i, ['uhygge', 'moerk']],
  [/fantasy|fantasi/i, ['magi', 'eventyr']],
  [/science.?fiction|sci-?fi|dystopi/i, ['fremtid']],
  [/romance|romantik|kærlighed|love stor/i, ['romantisk']],
  [/humor|comedy|komik|sjov/i, ['sjov']],
  [/biogra|memoir|erindring|selvbiografi/i, ['sandhistorie', 'inspirerende']],
  [/true crime/i, ['sandhistorie', 'krimi']],
  [/histor/i, ['historisk']],
  [/\bwar\b|krig|militær|military/i, ['krig']],
  [/children|børn|kids|juvenile|picture book/i, ['boernevenlig']],
  [/young adult|ungdom|teen/i, ['opvaekst']],
  [/self.?help|selvhjælp|personal development|personlig udvikling|motivation/i, ['inspirerende']],
  [/politi(c|k)|samfund/i, ['politik']],
  [/cook|mad|food|kogebog/i, ['mad']],
  [/travel|rejse/i, ['rejser']],
  [/nature|natur/i, ['natur']],
  [/music|musik/i, ['musik']],
  [/sport/i, ['sport']],
  [/legal|jura|law/i, ['jura']],
  [/paranormal|supernatural|overnaturlig/i, ['overnaturligt']],
  [/christmas|jul\b/i, ['jul']],
  [/feel.?good|cozy|hygge/i, ['hyggelig', 'feelgood']],
  [/erotic|erotik/i, ['voksen', 'romantisk']],
  [/art\b|kunst/i, ['kunst']],
  [/psycholog/i, ['psykologisk']],
  [/satire/i, ['satirisk']],
];

export function moodsFromGenres(genres: string[]): string[] {
  const out = new Set<string>();
  for (const g of genres) for (const [re, tags] of GENRE_MOODS) if (re.test(g)) tags.forEach((t) => out.add(t));
  return [...out];
}

const putTag = db.prepare('INSERT OR REPLACE INTO work_tags (work_key, tag, weight, source) VALUES (?, ?, ?, ?)');

/** Genre moods for books added since the last run: a slice at a time, yielding in between. */
async function fillFromGenres() {
  const slice = db.prepare("SELECT rowid, work_key, genres FROM books WHERE rowid > ? AND work_key IS NOT NULL AND genres IS NOT NULL AND genres != '[]' ORDER BY rowid LIMIT 1000");
  let after = Number(kvGet('moods.genreCursor') ?? 0);
  let n = 0;
  for (;;) {
    const rows = slice.all(after) as { rowid: number; work_key: string; genres: string }[];
    if (!rows.length) break;
    db.exec('BEGIN');
    try {
      for (const r of rows) {
        let g: string[] = [];
        try {
          g = JSON.parse(r.genres) as string[];
        } catch {
          /* not a list */
        }
        for (const t of moodsFromGenres(g)) {
          putTag.run(r.work_key, t, 0.6, 'genre');
          n++;
        }
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    after = rows[rows.length - 1]!.rowid;
    kvSet('moods.genreCursor', String(after));
    await new Promise((r) => setImmediate(r));
  }
  if (n) log.info(`genre moods: ${n} tags written`);
}

// ---------------- Cloudflare Workers AI ----------------
//
// The same Cloudflare account and token as Lantern Track (WORKER_ID, WORKER_API), with an
// allowance of our own: the account's free 10,000 neurons a day are shared by both apps,
// so we keep a small daily cap and stop at once when Cloudflare says the day is used up.
// Like Lantern Track's tag checks, a small model answers yes/no for a shortlist of moods,
// one book at a time; it is far steadier that way than picking freely among 50 keys.

const CF_ACCOUNT = process.env.WORKER_ID ?? '';
const CF_TOKEN = process.env.WORKER_API ?? '';
const CF_GATEWAY = process.env.WORKER_GATEWAY ?? 'default';
const MODEL = process.env.MOODS_AI_MODEL || '@cf/ibm-granite/granite-4.0-h-micro';
// Neurons per 1,000 tokens for the model above (Cloudflare's price table), for our own counter.
const PRICE_IN = Number(process.env.MOODS_AI_NEURONS_IN ?? 1.5);
const PRICE_OUT = Number(process.env.MOODS_AI_NEURONS_OUT ?? 10);
const AI_PER_DAY = Number(process.env.MOODS_AI_PER_DAY ?? 1500);
const NEURONS_PER_DAY = Number(process.env.MOODS_AI_NEURONS_PER_DAY ?? 2500);

/** Moods worth asking about for every book (the genre ones come on top). */
const GENERAL = ['hyggelig', 'feelgood', 'moerk', 'tankevaekkende', 'sjov', 'nervepirrende', 'roerende', 'inspirerende', 'episk', 'melankolsk', 'atmosfaerisk', 'psykologisk', 'barsk', 'romantisk', 'opvaekst', 'venskab', 'familieliv', 'gaadefuld'];
/** One line each, so a small model knows what the Danish keys mean. */
const MEANING: Record<string, string> = {
  hyggelig: 'cosy, warm, comforting', feelgood: 'uplifting, leaves you happy', moerk: 'dark, bleak themes', tankevaekkende: 'thought-provoking',
  sandhistorie: 'based on a true story or non-fiction', uhygge: 'horror, scary', krimi: 'crime, detectives, murder investigation', eventyr: 'adventure, quests',
  dyr: 'animals are central', musik: 'music is central', sport: 'sport is central', romantisk: 'romance is central', sjov: 'funny, humorous',
  nervepirrende: 'thrilling, suspenseful', roerende: 'moving, emotional', inspirerende: 'inspiring, motivating', episk: 'epic scale', gaadefuld: 'mysterious, puzzles',
  skaev: 'quirky, offbeat', melankolsk: 'melancholic, wistful', nostalgisk: 'nostalgic', barsk: 'gritty, harsh', opvaekst: 'coming of age',
  familieliv: 'family life', venskab: 'friendship', overnaturligt: 'supernatural', fremtid: 'set in the future, science fiction', tidsrejser: 'time travel',
  superhelte: 'superheroes', historisk: 'historical setting', krig: 'war', kup: 'heists, cons', spioner: 'spies, espionage', natur: 'nature, wilderness',
  mad: 'food, cooking', rejser: 'travel', jura: 'law, courtroom', hospital: 'medicine, hospital', boernevenlig: 'for children', voksen: 'adult, explicit',
  magi: 'magic, fantasy', monstre: 'monsters', overlevelse: 'survival', katastrofe: 'disaster', haevn: 'revenge', politik: 'politics',
  kunst: 'art, artists', atmosfaerisk: 'atmospheric, strong sense of place', satirisk: 'satire', psykologisk: 'psychological', bander: 'gangs, organised crime',
  rumvaesner: 'aliens', jul: 'Christmas',
};
const SYSTEM = 'You label books for a browsing page, where each label is a shelf readers pick from. Use what you know about the book as well as its description. ' +
  'A label fits when a reader choosing that shelf would expect this book there: it is what the book is mainly about, its setting for most of the story, or its overall mood. ' +
  'A label does NOT fit when it is only mentioned, a character\'s past, a single scene or a subplot. When unsure, answer false. ' +
  'Reply with JSON only, like {"label1": true, "label2": false}, using exactly the labels given.';

/** The most looked-at works without AI moods yet: one row per work, its most popular version. */
const aiTodo = db.prepare(`
  SELECT b.work_key, b.title, b.author, b.series_name, b.published_year, substr(coalesce(b.description, ''), 1, 500) description, b.genres
  FROM books b WHERE b.removed_at IS NULL AND b.work_key IS NOT NULL AND b.popularity > 0
    AND NOT EXISTS (SELECT 1 FROM work_tags_ai a WHERE a.work_key = b.work_key)
  ORDER BY b.popularity DESC LIMIT 200`);
const aiDone = db.prepare('INSERT OR REPLACE INTO work_tags_ai (work_key, done_at, ok) VALUES (?, ?, ?)');
const dropGenreTag = db.prepare("DELETE FROM work_tags WHERE work_key = ? AND tag = ? AND source = 'genre'");

type Todo = { work_key: string; title: string; author: string | null; series_name: string | null; published_year: string | null; description: string; genres: string | null };

class OutOfAllowance extends Error {}
let gatewayOffUntil = 0;

function isOutOfAllowance(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as { errors?: { code?: number | string; message?: string }[] };
    if (Array.isArray(parsed.errors)) {
      return parsed.errors.some((e) => Number(e?.code) === 4006 || /allocation|daily free/i.test(String(e?.message ?? '')));
    }
  } catch {
    /* non-JSON error body */
  }
  return /\bcode["']?\s*[:=]\s*["']?4006\b|neuron allocation|daily free allocation/i.test(text);
}

/** Normalise a key as a model may spell it (æøå or ae/oe/aa), and keep it only if it is ours. */
function keyOf(k: string): string | null {
  const n = k.toLowerCase().trim().replace(/æ/g, 'ae').replace(/ø/g, 'oe').replace(/å/g, 'aa');
  return isMood(n) ? n : null;
}

async function cfRun(messages: { role: string; content: string }[], maxTokens: number) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/ai/run/${MODEL}`;
  const go = (gateway: boolean) =>
    fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${CF_TOKEN}`,
        'Content-Type': 'application/json',
        'User-Agent': config.userAgent,
        ...(gateway ? { 'cf-aig-gateway-id': CF_GATEWAY, 'cf-aig-metadata': JSON.stringify({ app: 'lantern-books', feature: 'moods' }) } : {}),
      },
      body: JSON.stringify({ messages, max_tokens: maxTokens, temperature: 0 }),
      signal: AbortSignal.timeout(60_000),
    });
  const useGateway = CF_GATEWAY !== 'off' && Date.now() > gatewayOffUntil;
  let res = await go(useGateway);
  let text = await res.text();
  let outOfAllowance = !res.ok && isOutOfAllowance(text);
  // The gateway itself refusing: straight to Workers AI for an hour (as Lantern Track does).
  if (useGateway && [400, 401, 403, 404, 424].includes(res.status) && !outOfAllowance) {
    gatewayOffUntil = Date.now() + 3600_000;
    res = await go(false);
    text = await res.text();
    outOfAllowance = !res.ok && isOutOfAllowance(text);
  }
  if (outOfAllowance) throw new OutOfAllowance(text.slice(0, 200));
  if (!res.ok) throw new Error(`Workers AI HTTP ${res.status}: ${text.replace(/\s+/g, ' ').slice(0, 300)}`);
  const j = JSON.parse(text) as { result?: { response?: string; choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } } };
  const out = j.result?.response ?? j.result?.choices?.[0]?.message?.content ?? '';
  const u = j.result?.usage;
  const promptTokens = u?.prompt_tokens ?? Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4);
  const completionTokens = u?.completion_tokens ?? Math.ceil(out.length / 4);
  return { out, neurons: (promptTokens * PRICE_IN + completionTokens * PRICE_OUT) / 1000 };
}

/** Yes/no per candidate mood for one book; the first {...} in the answer, asked once more if it does not parse. */
async function askBook(r: Todo): Promise<{ yes: string[]; no: string[]; neurons: number }> {
  let genres: string[] = [];
  try {
    genres = JSON.parse(r.genres ?? '[]') as string[];
  } catch {
    /* not a list */
  }
  const candidates = [...new Set([...moodsFromGenres(genres), ...GENERAL])];
  const labels = candidates.map((k) => `${k}: ${MEANING[k] ?? k}`).join('\n');
  const about = [
    `Title: ${r.title}`,
    r.author && `Author: ${r.author}`,
    r.series_name && `Series: ${r.series_name}`,
    r.published_year && `Year: ${r.published_year}`,
    genres.length && `Genres: ${genres.join(', ')}`,
    r.description && `Description: ${r.description.replace(/\s+/g, ' ')}`,
  ].filter(Boolean).join('\n');
  const user = `${about}\n\nLabels:\n${labels}`;
  let neurons = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    const msgs = [{ role: 'system', content: SYSTEM }, { role: 'user', content: attempt ? `${user}\n\nReply exactly like {"${candidates[0]}": true, "${candidates[1]}": false}` : user }];
    const { out, neurons: n } = await cfRun(msgs, 400);
    neurons += n;
    const m = /\{[\s\S]*?\}/.exec(out);
    if (!m) continue;
    try {
      const j = JSON.parse(m[0]) as Record<string, unknown>;
      const yes: string[] = [];
      const no: string[] = [];
      for (const [k, v] of Object.entries(j)) {
        const key = keyOf(k);
        if (!key || !candidates.includes(key)) continue; // never a key we did not ask about
        (v === true || v === 'true' ? yes : no).push(key);
      }
      return { yes, no, neurons };
    } catch {
      /* ask once more */
    }
  }
  return { yes: [], no: [], neurons };
}

function today() {
  const d = new Date().toISOString().slice(0, 10);
  const used = JSON.parse(kvGet('moods.aiDay') ?? '{}') as { day?: string; n?: number; neurons?: number; blocked?: boolean };
  return used.day === d ? { day: d, n: used.n ?? 0, neurons: used.neurons ?? 0, blocked: !!used.blocked } : { day: d, n: 0, neurons: 0, blocked: false };
}

async function fillFromAi() {
  if (!CF_ACCOUNT || !CF_TOKEN || AI_PER_DAY <= 0) return;
  const day = today();
  if (day.blocked) return; // Cloudflare said the account's day is used up: wait for 00:00 UTC
  while (day.n < AI_PER_DAY && day.neurons < NEURONS_PER_DAY) {
    const todo = aiTodo.all() as Todo[];
    const seen = new Set<string>();
    const batch = todo.filter((r) => !seen.has(r.work_key) && seen.add(r.work_key)).slice(0, 25);
    if (!batch.length) break;
    for (const r of batch) {
      if (day.n >= AI_PER_DAY || day.neurons >= NEURONS_PER_DAY) break;
      try {
        const { yes, no, neurons } = await askBook(r);
        day.neurons += neurons;
        day.n++;
        db.exec('BEGIN');
        for (const k of yes) putTag.run(r.work_key, k, 0.8, 'ai');
        // A genre guess the model turned down is dropped (genres are broad: "Fantasy" is not always magic)
        for (const k of no) dropGenreTag.run(r.work_key, k);
        aiDone.run(r.work_key, Date.now(), yes.length || no.length ? 1 : 0);
        db.exec('COMMIT');
      } catch (e) {
        if (db.isTransaction) db.exec('ROLLBACK');
        if (e instanceof OutOfAllowance) {
          day.blocked = true;
          kvSet('moods.aiDay', JSON.stringify(day));
          log.info(`AI moods: Cloudflare allowance used up for today (${day.n} books, ~${Math.round(day.neurons)} neurons from us)`);
          return;
        }
        log.warn(`AI moods: ${errText(e)}`);
        kvSet('moods.aiDay', JSON.stringify(day));
        return; // try again next round
      }
      kvSet('moods.aiDay', JSON.stringify(day));
      if (day.n % 100 === 0) log.info(`AI moods: ${day.n} books today, ~${Math.round(day.neurons)} neurons`);
      await sleep(250);
    }
  }
  if (day.n) log.info(`AI moods today: ${day.n} books, ~${Math.round(day.neurons)} neurons`);
}

export function startMoodJob() {
  if (process.env.JOB_MOODS === '0') return;
  const missing = [!CF_ACCOUNT && 'WORKER_ID', !CF_TOKEN && 'WORKER_API'].filter(Boolean);
  log.info(missing.length ? `AI moods off: ${missing.join(' and ')} not set` : `AI moods on Workers AI (${MODEL}), up to ${NEURONS_PER_DAY} neurons and ${AI_PER_DAY} books a day`);
  (async () => {
    await sleep(120_000);
    for (;;) {
      await fillFromGenres().catch((e) => log.warn(`genre moods: ${errText(e)}`));
      await fillFromAi().catch((e) => log.warn(`AI moods: ${errText(e)}`));
      await sleep(3600_000);
    }
  })();
}

export function moodStatus() {
  const r = db.prepare("SELECT count(DISTINCT work_key) works, sum(source = 'ai') ai FROM work_tags").get() as { works: number; ai: number | null };
  const d = today();
  return { works: r.works, aiTags: r.ai ?? 0, aiToday: d.n, neuronsToday: Math.round(d.neurons), allowanceUsedUp: d.blocked, model: CF_ACCOUNT && CF_TOKEN ? MODEL : null };
}

/** Moods of works, strongest first (AI over genre when both say it). */
export function moodsOf(workKeys: string[]): Map<string, { tag: string; weight: number }[]> {
  const out = new Map<string, { tag: string; weight: number }[]>();
  if (!workKeys.length) return out;
  const rows = db
    .prepare(`SELECT work_key, tag, max(weight) weight FROM work_tags WHERE work_key IN (${workKeys.map(() => '?').join(',')}) GROUP BY work_key, tag ORDER BY weight DESC`)
    .all(...workKeys) as { work_key: string; tag: string; weight: number }[];
  for (const r of rows) {
    const l = out.get(r.work_key) ?? [];
    l.push({ tag: r.tag, weight: r.weight });
    out.set(r.work_key, l);
  }
  return out;
}
