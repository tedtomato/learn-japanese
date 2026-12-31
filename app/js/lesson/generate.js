// Turns a path node (or a practice request) into a list of exercises.
import { FAMILIAR_IDS, ITEMS, NODES, isWorkout } from '../course.js';
import { byUrgency, strength, isRecent } from '../srs.js';
import { L, LANG } from '../lang.js';
import { romajiMatch, latinKey } from '../normalise.js';
import { splitSyllables, toneNumbers } from '../pinyin.js';
import { t, langName } from '../strings.js';
import { GRAMMAR, STROKES, FILLERS as JP_FILLERS, FILLER_ROMAJI, GLOSS_FILLERS, CONJUGATIONS } from '../content/pack.js';
import { syllables } from '../romaji.js';

export function makeRng(seed = Date.now()) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle(list, rng = Math.random) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const pick = (list, rng) => list[Math.floor(rng() * list.length)];

const QUESTION_TYPES = {
  kana: { easy: ['kana2romaji', 'audio2kana'], hard: ['romaji2kana', 'audio2kana', 'kana2romaji'] },
  // Latin-alphabet courses have no spelling or reading tasks, so they get typing, gap and article tasks instead.
  word: { easy: ['jp2en', 'audio2jp'], hard: ['en2jp', 'spell', 'audio2jp', 'read', 'speak', 'recall-word', 'conjugation', 'tone', ...(L.latin ? ['dictation', 'article'] : [])] },
  sentence: { easy: ['build-jp2en'], hard: ['build-en2jp', 'build-audio', 'fast', 'speak', 'type-sentence', 'conj-sentence', ...(L.latin ? ['dictation', 'cloze', 'type-translate'] : [])] },
  kanji: { easy: ['kanji2meaning'], hard: ['meaning2kanji', 'kanji2meaning'] },
  kword: { easy: ['kword2meaning'], hard: ['kword2reading', 'kword2meaning'] },
  radical: { easy: ['radical2meaning'], hard: ['meaning2radical'] },
  fword: { easy: ['read'], hard: ['read'] },
};

// Extra tiles for translating into the language of the meanings (French in the English course).
const GLOSS_TILES = GLOSS_FILLERS || ['the', 'is', 'a', 'you', 'I', 'my', 'please', 'what', 'this', 'like', 'are', 'and'];

// Romaji for any sentence chunk, used to label Japanese tiles while hints are on.
let chunkRomaji;
export function romajiOfChunk(chunk) {
  if (!chunkRomaji) {
    chunkRomaji = new Map(Object.entries(FILLER_ROMAJI));
    for (const item of ITEMS.values()) {
      if (item.type === 'sentence') item.jp.forEach((c, i) => chunkRomaji.has(c) || chunkRomaji.set(c, item.romajiChunks[i]));
      if (item.type === 'word' && !chunkRomaji.has(item.jp)) chunkRomaji.set(item.jp, item.romaji);
    }
  }
  return chunkRomaji.get(chunk) || '';
}

export const enWords = (en) => en.split(/\s+/).filter(Boolean);
// Never answered yet (a kanji only spotted in a Kanji peek card counts as new): show its card first.
const isNew = (state, id) => !state.items[id]?.seen;

// ---- What the learner can read ----
// A character counts as readable once it has been answered right in a few sessions (box 3, which
// takes a couple of days), not the first time it is seen. extraIds: characters taught right now.
export const SOLID_BOX = 3;
export function knownChars(state, extraIds = []) {
  const set = new Set();
  for (const id of Object.keys(state.items)) {
    const it = ITEMS.get(id);
    if (it?.type === 'kana' && state.items[id].box >= SOLID_BOX) set.add(it.jp);
  }
  for (const id of extraIds) {
    const it = ITEMS.get(id);
    if (it?.type === 'kana') set.add(it.jp);
  }
  return set;
}
export const canRead = (item, chars) => item.chars?.length > 0 && item.chars.every((c) => chars.has(c));

// Latin words that start with an article (le café, el metro): the noun without it, the article, and the
// other article of the same kind (le ↔ la). Nothing for l' (no choice), plural articles, Spanish
// nouns that take el although feminine (el agua) and nouns that go with either gender (le professeur).
const ARTICLES = { fr: [['le', 'la'], ['un', 'une']], es: [['el', 'la'], ['un', 'una']], en: [['a', 'an']] };
const EITHER_GENDER = new Set(['professeur', 'médecin', 'livre', 'élève', 'estudiante', 'policía']);
export function articleParts(item) {
  const groups = ARTICLES[L.code];
  const m = L.latin && groups && item.type === 'word' && /^(\S+) (.+)$/.exec(item.jp);
  const group = m && groups.find((g) => g.includes(m[1].toLowerCase()));
  if (!group || EITHER_GENDER.has(m[2].toLowerCase()) || (L.code === 'es' && /^h?[aá]/i.test(m[2]))) return null;
  const article = m[1].toLowerCase();
  return { article, noun: m[2], group, wrong: group.find((a) => a !== article) };
}

function allowed(type, item, ctx) {
  // Typed and verb-form tasks come from the third level on (and in reviews and practice).
  if (['recall-word', 'type-sentence', 'conjugation', 'conj-sentence'].includes(type) && ctx.level < 2 && !ctx.review) return false;
  if (type === 'recall-word') return item.type === 'word' && ctx.known(item.id) && recallable(item);
  if (type === 'type-sentence') return item.type === 'sentence' && ctx.known(item.id) && item.romaji.replace(/[^a-z]/gi, '').length <= 40;
  if (type === 'conjugation' || type === 'conj-sentence') return !!pickConjugation(item, type, ctx);
  if (type === 'tone') return LANG === 'zh' && ctx.canListen && item.type === 'word' && ctx.known(item.id) && !!tonePattern(item);
  if (type.startsWith('audio') || type === 'build-audio' || type === 'fast' || type === 'dictation') return ctx.canListen && (type !== 'fast' || ctx.advanced);
  if (type === 'article') return !!articleParts(item);
  if (type === 'cloze') return item.type === 'sentence' && item.jp.length >= 2;
  if (type === 'type-translate') return item.type === 'sentence';
  if (type === 'speak') return ctx.canSpeak && ctx.level >= 1;
  // Chinese has no kana to spell with; reading a word's pinyin from its characters comes once the
  // word is well known (its pinyin hint is gone by then).
  if (type === 'spell') return LANG !== 'zh' && canRead(item, ctx.chars) && [...item.jp].length <= 5;
  if (type === 'read') return LANG === 'zh' ? item.type === 'word' && ctx.solid(item) : canRead(item, ctx.chars);
  if (type === 'meaning2radical' || type === 'meaning2kanji') return distractorPool(item, ctx).length >= 2;
  return true;
}

// Difficulty follows how well the item is known: shaky items get the easy tasks, solid ones the hard and
// typed ones (not in gentle lessons or retries, which choose for themselves).
export const EASY_BELOW = 0.34;
export const HARD_ABOVE = 0.67;
function adapted(item, difficulty, ctx) {
  const rec = ctx.records?.[item.id];
  if (ctx.adapt === false || ctx.gentle || !rec?.seen) return difficulty;
  const st = strength(rec, ctx.now);
  return st < EASY_BELOW ? 'easy' : st > HARD_ABOVE ? 'hard' : difficulty;
}

function questionType(item, difficulty, ctx) {
  const types = QUESTION_TYPES[item.type];
  difficulty = adapted(item, difficulty, ctx);
  const list = difficulty === 'any' ? [...types.easy, ...types.hard] : types[difficulty];
  const ok = list.filter((t) => allowed(t, item, ctx));
  // Not the same question about the same word twice in a session: another kind first, from the other
  // difficulty if need be (typed kinds stay behind their level, see allowed()).
  const fresh = (kinds) => kinds.filter((k) => !wasAsked(item, k, ctx));
  const others = [...types.easy, ...types.hard].filter((k) => allowed(k, item, ctx) && !(difficulty === 'easy' && PRODUCTION_KINDS.has(kindKey(k))));
  const choices = [fresh(ok), fresh(others), ok].find((l) => l.length);
  return choices ? pickKind(choices, ctx) : types.easy[0];
}

// The kind of task the session has had least so far, so it does not turn into six dictations in a row.
function pickKind(kinds, ctx) {
  const count = (k) => ctx.kinds?.get(kindKey(k)) || 0;
  const least = Math.min(...kinds.map(count));
  return pick(kinds.filter((k) => count(k) === least), ctx.rng);
}

// The kinds of question already built for each item in this session.
const kindKey = (kind) => (kind === 'recall-word' ? 'recall' : kind);
const wasAsked = (item, kind, ctx) => !!ctx.asked?.get(item.id)?.has(kindKey(kind));
function noteAsked(item, kind, ctx) {
  if (!ctx.asked) return;
  ctx.kinds.set(kindKey(kind), (ctx.kinds.get(kindKey(kind)) || 0) + 1);
  if (!ctx.asked.has(item.id)) ctx.asked.set(item.id, new Set());
  ctx.asked.get(item.id).add(kindKey(kind));
}

// Items of the same type the learner knows (plus this session's), used as wrong answers.
function distractorPool(item, ctx) {
  const katakana = (it) => /[ァ-ヶ]/.test(it.jp);
  const same = (id) => ITEMS.get(id)?.type === item.type && id !== item.id && (item.peek || !ITEMS.get(id).peek)
    && (item.type !== 'fword' || katakana(ITEMS.get(id)) === katakana(item));
  let pool = [...new Set([...ctx.sessionIds, ...ctx.knownIds])].filter(same);
  // Kanji options come from what the learner has met; unmet ones only top up a question that would have one option.
  const kanjiLike = ['kanji', 'kword', 'radical'].includes(item.type);
  if (pool.length < (kanjiLike ? 2 : 3)) {
    const extra = [...ITEMS.values()].filter((i) => same(i.id) && !i.peek && !pool.includes(i.id)
      && (i.unit === item.unit || item.type !== 'word'));
    pool = [...pool, ...shuffle(extra, ctx.rng).slice(0, (kanjiLike ? 2 : 6) - pool.length).map((i) => i.id)];
  }
  return pool;
}

const LABEL = { romaji: (i) => i.romaji, kana: (i) => i.jp, jp: (i) => i.jp, en: (i) => i.en };

// Characters beginners mix up; while learning, they are not offered as each other's wrong answers.
const LOOK_ALIKES = ['さちき', 'ねれわ', 'ぬめ', 'はほけ', 'るろ', 'いりこ', 'うらつ', 'あお', 'まも', 'たな', 'シツ', 'ソン', 'クケタ', 'ウワ', 'コロ', 'チテ'];
const lookAlike = (a, b) => LOOK_ALIKES.some((g) => g.includes(a) && g.includes(b));

// Now and then (1 in 3) one wrong answer is the same noun under the wrong article (la café for le café).
// It is not a real item, so the exercise carries it in `fakes`.
function withGenderFake(item, options, ctx) {
  const p = articleParts(item);
  if (!p || ctx.rng() >= 1 / 3 || options.length < 3) return { options };
  const text = `${p.wrong} ${p.noun}`;
  if ([...ITEMS.values()].some((i) => i.type === 'word' && i.jp.toLowerCase() === text.toLowerCase())) return { options };
  const fake = { id: `gender:${text}`, type: 'word', jp: text, romaji: text, en: '' };
  const victim = pick(options.filter((id) => id !== item.id), ctx.rng);
  return { options: options.map((id) => (id === victim ? fake.id : id)), fakes: { [fake.id]: fake } };
}

// Sentence chunks from the whole course, for the wrong answers of a gap exercise.
let courseChunks;
// Two chunks from other sentences (those the learner has met first); never one that is in this sentence,
// even in another case or without accents.
function clozeDistractors(item, ctx) {
  courseChunks ||= [...ITEMS.values()].filter((i) => i.type === 'sentence').flatMap((i) => i.jp);
  const taken = new Set(item.jp.map(latinKey));
  const out = [];
  for (const c of [...shuffle(sentencePool(ctx).flatMap((x) => x.jp), ctx.rng), ...shuffle(courseChunks, ctx.rng)]) {
    const key = latinKey(c);
    if (!key || taken.has(key)) continue;
    taken.add(key);
    out.push(c);
    if (out.length === 2) break;
  }
  return out;
}

// か and カ (or じ and ぢ, お and を) sound the same: never offered together when the question is the sound.
const soundOf = (i) => (i.romaji || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '').replace(/^wo$/, 'o');

// ctx.wrongCount: how many wrong answers to offer (3 normally; fewer in gentle kana lessons).
function choiceOptions(item, answerKind, ctx, prompt = '') {
  const label = LABEL[answerKind];
  const seen = new Set([label(item)]);
  const wanted = ctx.wrongCount ?? (ctx.gentle && item.type === 'kana' ? 2 : 3);
  const options = [];
  for (const id of shuffle(distractorPool(item, ctx), ctx.rng)) {
    const other = ITEMS.get(id);
    const l = label(other);
    if (!l || seen.has(l)) continue;
    if (['audio', 'romaji'].includes(prompt) && soundOf(other) && soundOf(other) === soundOf(item)) continue;
    if (ctx.gentle && item.type === 'kana' && lookAlike(item.jp, other.jp)) continue;
    seen.add(l);
    options.push(id);
    if (options.length === wanted) break;
  }
  return shuffle([...options, item.id], ctx.rng);
}

// With `bySound`, Japanese tiles that sound like part of an answer chunk are left out: を next to
// げんき sounds exactly like おげんき, so a listener could not tell them apart.
function tileDistractors(answer, candidates, count, ctx, bySound = false) {
  const lower = new Set(answer.map((w) => w.toLowerCase()));
  const sounds = bySound && !L.latin ? answer.map(romajiOfChunk).filter(Boolean) : [];
  const clash = (r) => r && sounds.some((a) => a.startsWith(r) || a.endsWith(r) || r.startsWith(a) || r.endsWith(a));
  const pool = candidates.filter((w) => {
    const key = w.toLowerCase();
    if (lower.has(key) || clash(romajiOfChunk(w).replace(/ /g, ''))) return false;
    lower.add(key);
    return true;
  });
  return shuffle(pool, ctx.rng).slice(0, count);
}

const sentencePool = (ctx) => [...new Set([...ctx.sessionIds, ...ctx.knownIds])].map((id) => ITEMS.get(id)).filter((i) => i?.type === 'sentence');

// ---- Typed tasks and verb forms ----
const recallable = (item) => item.romaji.replace(/[^a-z]/g, '').length <= 14;

// Tones of a Chinese word of one or two syllables, as digits ("3", "24"); null when a syllable is neutral,
// the word has a third-tone pair (sandhi changes how it sounds) or contains 不 / 一 (they change too).
export function tonePattern(item) {
  if (LANG !== 'zh' || item.type !== 'word' || /[不一]/.test(item.jp)) return null;
  const parts = splitSyllables(item.romaji.replace(/\s+/g, ''));
  if (!parts || parts.length > 2) return null;
  const digits = toneNumbers(parts.join('')).replace(/[^1-4]/g, '');
  if (digits.length !== parts.length || digits === '33') return null;
  return digits;
}
const TONE_NAMES = { 1: 'flat', 2: 'rising', 3: 'dipping', 4: 'falling' };
export const toneLabel = (pattern) => (pattern.length === 1
  ? `Tone ${pattern} · ${TONE_NAMES[pattern]}`
  : `Tones ${pattern[0]} + ${pattern[1]} · ${[...pattern].map((d) => TONE_NAMES[d]).join(', ')}`);

// Verb forms (CONJUGATIONS) are tied to the words that show them: the verb itself, a word that is one of its
// forms, or its example sentence. A form is asked once one of those has been answered.
let conjLinks;
const looseKey = (text) => text.toLowerCase().replace(/[\s.,!?。！？，、'’]/g, '');
function conjugationLinks() {
  if (conjLinks) return conjLinks;
  conjLinks = new Map();
  for (const c of CONJUGATIONS) {
    const forms = new Set(Object.values(c.forms));
    const example = c.example && looseKey(c.example.jp);
    for (const it of ITEMS.values()) {
      const linked = (it.type === 'word' && (it.jp === c.verb || forms.has(it.jp))) || (it.type === 'sentence' && example && looseKey(it.text) === example);
      if (linked) conjLinks.set(it.id, [...(conjLinks.get(it.id) || []), c]);
    }
  }
  return conjLinks;
}

// The form of `forms` that appears in the sentence (longest match, on word boundaries for Latin text).
function formInSentence(forms, sentence) {
  const lower = sentence.toLowerCase();
  let best = null;
  for (const [label, form] of Object.entries(forms)) {
    const at = lower.indexOf(form.toLowerCase());
    if (at < 0) continue;
    if (L.latin && (/\p{L}/u.test(lower[at - 1] || '') || /\p{L}/u.test(lower[at + form.length] || ''))) continue;
    if (!best || form.length > best.form.length) best = { label, at, form, text: sentence.slice(at, at + form.length) };
  }
  return best;
}

// Wrong answers for a verb form: the verb's other forms (same tense first), never the same text twice.
function formOptions(c, label, answer, ctx) {
  const key = (x) => (L.latin ? latinKey(x) : x);
  const group = (l) => /\(([^)]*)\)/.exec(l)?.[1] || '';
  const seen = new Set([key(answer)]);
  const others = Object.entries(c.forms).filter(([l]) => l !== label);
  const same = shuffle(others.filter(([l]) => group(l) === group(label)), ctx.rng);
  const rest = shuffle(others.filter(([l]) => group(l) !== group(label)), ctx.rng);
  const out = [];
  for (const [l, form] of [...same, ...rest]) {
    if (seen.has(key(form))) continue;
    seen.add(key(form));
    out.push(l);
    if (out.length === 3) break;
  }
  return out;
}

// A buildable verb-form task for this item, or null. variant: 'conjugation' (name the form) or 'conj-sentence'.
function pickConjugation(item, variant, ctx) {
  if (!CONJUGATIONS.length || !ctx.known(item.id)) return null;
  const options = (conjugationLinks().get(item.id) || []).filter((c) => {
    if (variant === 'conj-sentence' && !(c.example && formInSentence(c.forms, c.example.jp))) return false;
    return new Set(Object.values(c.forms).map((f) => (L.latin ? latinKey(f) : f))).size >= 3;
  });
  return options.length ? pick(options, ctx.rng) : null;
}

// Reading aid under a form: pinyin (zh) or romaji (ja); none in Latin-alphabet courses.
function formRomaji(c, form) {
  if (L.latin) return null;
  const label = Object.keys(c.forms).find((l) => c.forms[l] === form);
  if (c.formsRomaji) return c.formsRomaji[label] || null;
  return LANG === 'ja' ? syllables(form).map((x) => x.romaji).join('') : null;
}

function conjugationExercise(item, variant, ctx, base) {
  const c = pickConjugation(item, variant, ctx);
  let label;
  let answer;
  let prompt = null;
  if (variant === 'conj-sentence') {
    const m = formInSentence(c.forms, c.example.jp);
    const before = c.example.jp.slice(0, m.at).trim();
    const after = c.example.jp.slice(m.at + m.form.length).trim();
    [label, answer] = [m.label, m.text];
    prompt = [...(before ? [before] : []), null, ...(after ? [after] : [])];
  } else {
    label = pick(Object.keys(c.forms), ctx.rng);
    answer = c.forms[label];
  }
  // A sentence-initial form is capitalised in the sentence: offer the others the same way.
  const cap = (x) => (/^\p{Lu}/u.test(answer) ? x[0].toUpperCase() + x.slice(1) : x);
  const options = shuffle([answer, ...formOptions(c, label, answer, ctx).map((l) => cap(c.forms[l]))], ctx.rng);
  const romaji = Object.fromEntries(options.map((o) => [o, formRomaji(c, o) || formRomaji(c, o.toLowerCase())]).filter(([, r]) => r));
  const verbRomaji = L.latin ? null : LANG === 'ja' ? syllables(c.verb).map((x) => x.romaji).join('') : [...ITEMS.values()].find((i) => i.type === 'word' && i.jp === c.verb)?.romaji;
  return { ...base, type: 'conjugation', kind: variant, variant, verb: c.verb, verbRomaji,
    meaning: c.meaning, label, answer, options, optionRomaji: romaji, prompt, en: c.example?.en,
    instruction: variant === 'conj-sentence' ? t('Fill the gap — {en}', { en: c.example.en }) : t('Which form is it?') };
}

// Hear a Chinese word, pick its tone pattern from four.
function toneExercise(item, ctx, base) {
  const answer = tonePattern(item);
  const all = answer.length === 1 ? ['1', '2', '3', '4'] : ['1', '2', '3', '4'].flatMap((a) => ['1', '2', '3', '4'].map((b) => a + b)).filter((x) => x !== '33');
  const wrong = answer.length === 1 ? all.filter((x) => x !== answer) : shuffle(all.filter((x) => x !== answer), ctx.rng).slice(0, 3);
  const options = shuffle([answer, ...wrong], ctx.rng).map(toneLabel);
  return { ...base, type: 'tone', kind: 'tone', prompt: 'audio', answer: toneLabel(answer), options, hint: false,
    instruction: t('Which tone do you hear?') };
}

function buildExercise(item, type, ctx) {
  noteAsked(item, type, ctx);
  const base = { itemIds: [item.id], itemId: item.id, hint: ctx.romajiHint(item), kind: type };
  // Gentle kana questions (first time through a "Read it" lesson) have no countdown.
  const choice = (prompt, answerKind, instruction) => {
    const chosen = choiceOptions(item, answerKind, ctx, prompt);
    const { options, fakes } = answerKind === 'jp' && L.latin ? withGenderFake(item, chosen, ctx) : { options: chosen };
    return { ...base, type: 'choice', prompt, answerKind, options, ...(fakes ? { fakes } : {}), instruction,
      untimed: !!(ctx.gentle && ['kana', 'fword'].includes(item.type)) };
  };
  switch (type) {
    case 'kana2romaji': return choice('jp', 'romaji', t('What sound is this?'));
    case 'romaji2kana': return choice('romaji', 'kana', `Which one is “${item.romaji}”?`);
    case 'audio2kana': return choice('audio', 'kana', t('What do you hear?'));
    case 'jp2en': return choice('jp', 'en', t('What does this mean?'));
    case 'en2jp': return choice('en', 'jp', t('How do you say “{en}”?', { en: item.en, lang: langName() }));
    case 'audio2jp': return choice('audio', 'jp', t('What do you hear?'));
    case 'read': return { ...choice('jp', 'romaji', t('How do you read this?')), hint: false };
    case 'kanji2meaning':
    case 'kword2meaning':
    case 'radical2meaning':
      return { ...choice('kanji', 'en', t('What does this mean?')), hint: false, clue: item.story || null };
    case 'meaning2kanji':
    case 'meaning2radical':
      return { ...choice('en', 'jp', t('Which one means “{en}”?', { en: item.en })), hint: false, clue: item.story || null };
    case 'kword2reading':
      return { ...choice('kanji', 'romaji', t('How do you read this?')), hint: false, clue: item.kanji.map((k) => `${k} = ${ITEMS.get(`kj-${k}`)?.en || ''}`).join(' · ') };
    case 'speak':
      return { ...base, type: 'speak', instruction: t('Say it out loud') };
    case 'spell': {
      const answer = [...item.jp];
      const known = [...ctx.chars];
      const extra = tileDistractors(answer, known.length >= 4 ? known : ['あ', 'い', 'う', 'え', 'お', 'か'], Math.min(3, Math.max(2, answer.length)), ctx);
      return { ...base, type: 'build', mode: 'spell', answer, tiles: shuffle([...answer, ...extra], ctx.rng), instruction: 'Spell it' };
    }
    case 'build-jp2en': {
      const answer = enWords(item.en);
      const others = sentencePool(ctx).flatMap((s) => enWords(s.en));
      const extra = tileDistractors(answer, [...others, ...GLOSS_TILES], 3, ctx);
      return { ...base, type: 'build', mode: 'jp2en', answer, accept: item.accept, tiles: shuffle([...answer, ...extra], ctx.rng), instruction: t('Translate this sentence') };
    }
    case 'build-en2jp':
    case 'build-audio':
    case 'fast': {
      const answer = item.jp;
      const others = sentencePool(ctx).flatMap((s) => s.jp);
      const extra = tileDistractors(answer, [...others, ...JP_FILLERS], 3, ctx, true);
      const mode = { 'build-audio': 'audio', fast: 'fast', 'build-en2jp': 'en2jp' }[type];
      const tiles = shuffle([...answer, ...extra], ctx.rng);
      const tileRomaji = base.hint ? tiles.map(romajiOfChunk) : null;
      const instruction = { audio: t('Tap what you hear'), fast: t('Fast talk! Tap the words you hear'), en2jp: t('Translate into {lang}', { lang: langName() }) }[mode];
      return { ...base, type: 'build', mode, answer, tiles, tileRomaji, instruction };
    }
    // Typed from sound or from the meaning: the player's recall task with another prompt.
    case 'dictation': return { ...base, type: 'recall', mode: 'dictation', instruction: t('Type what you hear') };
    case 'type-translate': return { ...base, type: 'recall', mode: 'translate', instruction: t('Type the meaning') };
    // A sentence with one chunk hidden: pick it from three.
    case 'cloze': {
      const pickable = item.jp.map((c, i) => i).filter((i) => latinKey(item.jp[i]).length >= 2);
      const gap = pick(pickable.length ? pickable : item.jp.map((c, i) => i), ctx.rng);
      const answer = item.jp[gap];
      return { ...base, type: 'cloze', prompt: item.jp.map((c, i) => (i === gap ? null : c)), answer, en: item.en,
        options: shuffle([answer, ...clozeDistractors(item, ctx)], ctx.rng), instruction: t('Fill the gap — {en}', { en: item.en }) };
    }
    // Typed from the meaning: a word or a whole sentence, from memory.
    case 'recall-word': return { ...base, type: 'recall', kind: 'recall' };
    case 'type-sentence': return { ...base, type: 'type-sentence', kind: 'type-sentence', hint: false, instruction: t('Type it in {lang}…', { lang: langName() }) };
    case 'conjugation':
    case 'conj-sentence': return conjugationExercise(item, type, ctx, base);
    case 'tone': return toneExercise(item, ctx, base);
    // Which article goes with this noun?
    case 'article': {
      const p = articleParts(item);
      return { ...base, type: 'cloze', prompt: [null, p.noun], answer: p.article, en: item.en, art: item.art,
        options: shuffle(p.group, ctx.rng), instruction: t('Which article goes with “{en}”?', { en: item.en }) };
    }
    default:
      throw new Error(`Unknown question type ${type}`);
  }
}

function matchExercise(ids, ctx) {
  const pairable = ids.filter((id) => ['kana', 'word', 'kword', 'kanji'].includes(ITEMS.get(id)?.type));
  const byType = {};
  pairable.forEach((id) => (byType[ITEMS.get(id).type] ||= []).push(id));
  const [type, list] = Object.entries(byType).sort((a, b) => b[1].length - a[1].length)[0] || [];
  if (!list || list.length < 3) return null;
  const right = type === 'kana' ? 'romaji' : 'en';
  const labels = new Set();
  const pairs = list.filter((id) => {
    const l = LABEL[right](ITEMS.get(id));
    if (labels.has(l)) return false;
    labels.add(l);
    return true;
  }).slice(0, 5);
  if (pairs.length < 3) return null;
  return { type: 'match', untimed: !!ctx.gentle, itemIds: pairs, pairs, right, hint: type === 'word' && pairs.some((id) => ctx.romajiHint(ITEMS.get(id))), instruction: t('Tap the matching pairs') };
}

// The dialogue heard least recently (never heard first), so a unit's dialogues take turns.
export function nextDialogue(ids, state, rng) {
  const heard = state.heard || {};
  const oldest = Math.min(...ids.map((id) => heard[id] || 0));
  return pick(ids.filter((id) => (heard[id] || 0) === oldest), rng);
}

// The conversation for a lesson: one of the unit's own that was never heard, else the one heard longest ago
// in this unit or any before it. None at all when every one of them was heard in the last three days.
export const DIALOGUE_REST_MS = 3 * 24 * 60 * 60 * 1000;
export function lessonDialogue(node, state, rng, now) {
  const heard = state.heard || {};
  const own = node.unit?.dialogueIds || [];
  const unheard = own.filter((id) => !heard[id]);
  if (unheard.length) return pick(unheard, rng);
  const units = [...new Set(NODES.slice(0, node.index).map((n) => n.unit))];
  const pool = [...new Set([...own, ...units.flatMap((u) => u.dialogueIds || [])])].filter((id) => now - (heard[id] || 0) >= DIALOGUE_REST_MS);
  return pool.length ? nextDialogue(pool, state, rng) : null;
}

// A question about a conversation: one of its `questions` when it has several (the first option is the answer).
function dialogueExercise(id, ctx, q = null) {
  const d = ITEMS.get(id);
  const { question, options } = q || (d.questions?.length ? pick(d.questions, ctx.rng) : d);
  return { type: 'dialogue', itemId: id, itemIds: [], options: shuffle(options, ctx.rng), answer: options[0], instruction: question };
}

// Orders the exercises: the same item stays at least two tasks apart, and the same kind of task does not come
// three times in a row, as far as the list allows. Items with most questions left go first, so they do
// not pile up at the end. `before`: what is played just ahead of this list.
function spread(list, rng, before = []) {
  const rest = shuffle(list, rng);
  const out = [...before];
  const left = new Map();
  rest.forEach((e) => left.set(e.itemId, (left.get(e.itemId) || 0) + 1));
  while (rest.length) {
    const [last, prev] = [out[out.length - 1], out[out.length - 2]];
    const cost = (e) => (last?.itemId === e.itemId ? 100 : 0) + (prev?.itemId === e.itemId ? 30 : 0)
      + (last?.kind === e.kind ? (prev?.kind === e.kind ? 20 : 3) : 0) - Math.min(left.get(e.itemId), 5);
    let best = 0;
    for (let i = 1; i < rest.length; i++) if (cost(rest[i]) < cost(rest[best])) best = i;
    const [e] = rest.splice(best, 1);
    left.set(e.itemId, left.get(e.itemId) - 1);
    out.push(e);
  }
  return out.slice(before.length);
}

export function context({ state, sessionIds, level, rng, canListen = true, canSpeak = false, advanced = false, readMode = false, now = Date.now() }) {
  const knownIds = Object.keys(state.items).filter((id) => ITEMS.has(id));
  // Reading lessons count the characters they are teaching; other lessons only well-known ones.
  const chars = knownChars(state, readMode ? sessionIds : []);
  const always = state.settings?.romaji === 'always';
  return {
    rng, level, canListen, canSpeak, advanced, sessionIds, knownIds, chars, now, records: state.items, asked: new Map(), kinds: new Map(),
    // Answered before (an item only introduced in this session does not count): typed tasks need it.
    known: (id) => !isNew(state, id),
    // Kana the learner has met, for tasks written in kana that are not tied to one word.
    metKana: new Set(Object.keys(state.items).map((id) => ITEMS.get(id)).filter((i) => i?.type === 'kana').map((i) => i.jp)),
    // Romaji over Japanese: until the learner reads every character of the word well; sentences
    // keep it until the sentence itself is well known; "Always" in settings keeps it on.
    solid: (item) => state.items[item.id]?.box >= SOLID_BOX,
    romajiHint: (item) => {
      if (!['word', 'sentence'].includes(item.type)) return false;
      // Latin-alphabet courses have no separate reading to show.
      if (L.latin) return false;
      if (always) return true;
      // Chinese: pinyin stays over a word or sentence until that word or sentence is well known.
      if (LANG === 'zh') return !(state.items[item.id]?.box >= SOLID_BOX);
      if (!canRead(item, chars)) return true;
      if (item.type === 'sentence' && !readMode && !(state.items[item.id]?.box >= SOLID_BOX)) return true;
      return !readMode && level < 1 && isNew(state, item.id);
    },
  };
}

// Kanji only spotted in a "Did you know" card (peeks) are never taught on the path, so they stay in Practice.
// pool: choose from these items only. fill: the learner asked to practise, so recently answered items (longest ago first) make up the numbers.
function pickReview(state, exclude, count, rng, now, { peeks = false, fill = false, pool = null } = {}) {
  const learned = Object.keys(state.items).filter((id) => ITEMS.has(id) && (!pool || pool.has(id)) && !exclude.includes(id) && ITEMS.get(id).type !== 'dialogue'
    && (peeks || !ITEMS.get(id).peek));
  // Something answered in the last few hours and not due yet is left alone: fewer reviews beat asking
  // the previous lesson's words again right away.
  const rested = learned.filter((id) => !isRecent(state.items[id], now));
  const urgent = rested.sort(byUrgency(state.items, now)).slice(0, Math.max(count * 2, 6));
  const chosen = shuffle(urgent, rng).slice(0, count);
  if (fill && chosen.length < count) {
    const recent = learned.filter((id) => isRecent(state.items[id], now)).sort((a, b) => state.items[a].last - state.items[b].last);
    chosen.push(...recent.slice(0, count - chosen.length));
  }
  return chosen;
}

const hasStrokes = (item) => (item.type === 'kana' || item.type === 'kanji' || item.type === 'radical') && STROKES[item.jp];

// opts: level, rng, now, canListen, canSpeak
// Recall without options: the meaning is shown and the learner types the word in romaji — producing
// a word makes it stick better than picking it. Only words already met, and short enough to type.
function recallExercises(ids, state, count, rng, ctx) {
  const words = [...new Set(ids)].map((id) => ITEMS.get(id))
    .filter((it) => it?.type === 'word' && !isNew(state, it.id) && it.romaji.replace(/[^a-z]/g, '').length <= 14 && !wasAsked(it, 'recall', ctx));
  return shuffle(words, rng).slice(0, count).map((it) => {
    noteAsked(it, 'recall', ctx);
    return { type: 'recall', itemId: it.id, itemIds: [it.id], kind: 'recall' };
  });
}

// ---- Production weighting ----
// Typed or built-into-the-language tasks (not picked from options) make words stick: from the third level on,
// in reviews and in practice at least 40% of the scored tasks are of that kind.
export const PRODUCTION_SHARE = 0.4;
export const PRODUCTION_KINDS = new Set(['recall', 'dictation', 'type-translate', 'type-sentence', 'build-en2jp', 'spell', 'cloze', 'conjugation', 'conj-sentence']);
const SCORED_TYPES = new Set(['choice', 'build', 'recall', 'type-sentence', 'cloze', 'conjugation', 'tone']);
export const isProduction = (ex) => PRODUCTION_KINDS.has(ex.kind);
export const isScored = (ex) => SCORED_TYPES.has(ex.type);

// A production task for an item the learner has answered before, or null.
function productionFor(item, ctx, repeat) {
  const options = item.type === 'word' ? ['recall-word', 'spell', 'conjugation', ...(L.latin ? ['dictation'] : [])]
    : item.type === 'sentence' ? ['type-sentence', 'build-en2jp', 'conj-sentence', ...(L.latin ? ['cloze', 'type-translate'] : [])] : [];
  const ok = options.filter((o) => allowed(o, item, ctx) && !(o === 'dictation' && !ctx.canListen));
  const fresh = ok.filter((o) => !wasAsked(item, o, ctx));
  const from = fresh.length || !repeat ? fresh : ok;
  return from.length ? buildExercise(item, pickKind(from, ctx), ctx) : null;
}

// Japanese: once the characters of a word are well known, one task per lesson asks the learner to read it
// (so the romaji over it fades and reading gets practised from the first units on).
function ensureReading(list, ctx, state) {
  if (list.some((e) => e.kind === 'read' && ITEMS.get(e.itemId)?.type === 'word')) return;
  const at = list.findIndex((e) => e.type === 'choice' && !isNew(state, e.itemId) && ITEMS.get(e.itemId)?.type === 'word' && !['read', 'speak'].includes(e.kind)
    && canRead(ITEMS.get(e.itemId), ctx.chars));
  if (at >= 0) list[at] = buildExercise(ITEMS.get(list[at].itemId), 'read', ctx);
}

// Swaps choice tasks for production ones, in place, until the share is reached (as far as items allow).
function raiseProduction(list, ctx, share = PRODUCTION_SHARE) {
  const scored = () => list.filter(isScored).length;
  const produced = () => list.filter((e) => isScored(e) && isProduction(e)).length;
  // First tasks the word has not had in this session; the same one twice only if the share needs it.
  for (const repeat of [false, true]) {
    const swappable = shuffle(list.map((e, i) => i).filter((i) => isScored(list[i]) && !isProduction(list[i]) && list[i].itemId && list[i].kind !== 'read' && !list[i].retry), ctx.rng);
    for (const i of swappable) {
      if (produced() >= Math.ceil(share * scored())) return list;
      const item = ITEMS.get(list[i].itemId);
      if (!item || !ctx.known(item.id)) continue;
      const alt = productionFor(item, ctx, repeat);
      if (alt) list[i] = alt;
    }
  }
  return list;
}

// Lenient check of typed answers lives with the other text normalisers.
export { romajiMatch };

export function generateLesson(node, state, opts = {}) {
  const { rng = makeRng(), now = Date.now() } = opts;
  let level = opts.level || 0;
  if (node.kind === 'story') return generateStory(node, state, opts);
  const workout = isWorkout(node, level) && generateWorkout(node, state, opts);
  if (workout) return workout;
  const isReview = node.kind === 'review';
  if (isReview) level = Math.max(level, 1);
  const readMode = node.kind === 'read';
  const targets = isReview ? shuffle(node.items, rng).slice(0, 10) : node.items;
  const readWords = readMode ? node.readWords || [] : [];
  const reviewIds = pickReview(state, [...node.items, ...readWords], isReview ? 2 : Math.max(2, Math.round(targets.length * 0.6)), rng, now);
  const ctx = context({ state, sessionIds: [...targets, ...readWords, ...reviewIds], level, rng, readMode, now,
    canListen: opts.canListen !== false, canSpeak: !!opts.canSpeak, advanced: node.sectionIndex > 0 || level >= 2 });
  // First time through a "Read it" lesson: fewer choices, no look-alikes, no countdown.
  ctx.gentle = readMode && level === 0;
  ctx.review = isReview;
  const goal = isReview ? 14 : 9 + Math.min(level, 4);

  const head = [];
  const rest = [];
  const pair = [];
  let guesses = 0;
  for (const id of targets) {
    const item = ITEMS.get(id);
    const gentleKana = ctx.gentle && item.type === 'kana' && isNew(state, id);
    if (isNew(state, id)) {
      // Guess first: a new word's meaning is guessed (not scored) before it is taught — trying, even
      // wrongly, makes the answer stick better. Two per lesson at most.
      if (item.type === 'word' && !isReview && guesses < 2) {
        const others = [...new Set(targets.map((t) => ITEMS.get(t)).filter((w) => w.type === 'word' && w.en !== item.en).map((w) => w.en))];
        if (others.length >= 2) {
          guesses += 1;
          head.push({ type: 'guess', itemId: id, itemIds: [], options: shuffle([item.en, ...shuffle(others, rng).slice(0, 2)], rng) });
        }
      }
      head.push({ type: 'intro', itemId: id, itemIds: [], hint: ctx.romajiHint(item) || item.type === 'kana' });
      if (hasStrokes(item) && item.type !== 'radical') head.push({ type: 'trace', itemId: id, itemIds: [id], kind: 'trace' });
      // Learn one, check one: a two-choice question on the new character before the next one.
      if (gentleKana) head.push(buildExercise(item, 'kana2romaji', { ...ctx, wrongCount: 1 }));
    }
    // Small steps: every two new characters are practised together (hear it, pick it) before the next ones.
    if (gentleKana) {
      pair.push(id);
      if (pair.length === 2) {
        for (const pid of shuffle(pair, rng)) {
          const type = ctx.canListen ? 'audio2kana' : 'romaji2kana';
          head.push({ ...buildExercise(ITEMS.get(pid), type, ctx), options: shuffle([...pair], rng) });
        }
        pair.length = 0;
      }
    }
    const first = buildExercise(item, questionType(item, level >= 2 || isReview ? 'any' : 'easy', ctx), ctx);
    (!isNew(state, id) || isReview || gentleKana ? rest : head).push(first);
    // Gentle kana lessons already ask each character three times (check, pair, first): no fourth ask.
    if (!isReview && !gentleKana) rest.push(buildExercise(item, questionType(item, level >= 1 ? 'hard' : 'any', ctx), ctx));
  }
  // Reading practice with words the learner already knows, written with this lesson's characters.
  if (readMode) {
    const fresh = new Set(targets.map((id) => ITEMS.get(id).jp));
    // Any character met before counts here (not only well-known ones): it is practice, with a picture after.
    const met = new Set([...fresh, ...Object.keys(state.items).map((id) => ITEMS.get(id)).filter((i) => i?.type === 'kana').map((i) => i.jp)]);
    const familiar = FAMILIAR_IDS.map((id) => ITEMS.get(id))
      .filter((w) => canRead(w, met) && w.chars.some((c) => fresh.has(c)));
    for (const w of shuffle(familiar, rng).slice(0, 2)) {
      rest.push({ ...buildExercise(w, 'read', ctx), instruction: 'You know this word! How do you read it?' });
    }
  }
  for (const id of readWords) rest.push(buildExercise(ITEMS.get(id), pick(['read', 'jp2en'].filter((t) => allowed(t, ITEMS.get(id), ctx)), rng) || 'jp2en', ctx));
  for (const id of reviewIds) rest.push(buildExercise(ITEMS.get(id), questionType(ITEMS.get(id), 'any', ctx), ctx));

  const match = matchExercise(shuffle([...targets, ...readWords, ...reviewIds], rng), ctx);
  let scored = head.filter((e) => e.type !== 'intro').length + rest.length + (match ? 1 : 0);
  // Short lessons are filled up with older words that have rested, then with the lesson's own.
  const older = scored < goal ? pickReview(state, ctx.sessionIds, goal - scored, rng, now) : [];
  for (const id of older) {
    rest.push(buildExercise(ITEMS.get(id), questionType(ITEMS.get(id), 'any', ctx), ctx));
    scored += 1;
  }
  let n = 0;
  while (scored < goal && n < 40) {
    const item = ITEMS.get(targets[n % targets.length]);
    rest.push(buildExercise(item, questionType(item, level >= 1 ? 'hard' : 'any', ctx), ctx));
    scored += 1;
    n += 1;
  }
  // Recall without options, from the second level: type a word you have met (one, two in reviews).
  if (level >= 1 && !readMode) rest.push(...recallExercises([...targets, ...reviewIds], state, isReview ? 2 : 1, rng, ctx));
  if (LANG === 'ja' && level >= 1 && !readMode) ensureReading(rest, ctx, state);
  if ((level >= 2 || isReview) && !readMode) {
    const all = raiseProduction([...head, ...rest], ctx);
    head.splice(0, head.length, ...all.slice(0, head.length));
    rest.splice(0, rest.length, ...all.slice(head.length));
  }
  const body = spread(rest, rng, head.slice(-2));
  if (match) body.splice(Math.max(1, Math.floor(body.length * 0.6)), 0, match);

  // A grammar card goes right before the first sentence exercise (always the first time).
  if (node.grammar && GRAMMAR[node.grammar] && (level === 0 || rng() < 0.3)) {
    const at = body.findIndex((e) => ITEMS.get(e.itemId)?.type === 'sentence');
    body.splice(at === -1 ? 0 : at, 0, { type: 'grammar', grammarId: node.grammar, itemIds: [], kind: 'grammar' });
  }
  // From the second level on, units with conversations add one to listen to.
  const dialogue = level >= 1 && ctx.canListen ? lessonDialogue(node, state, rng, now) : null;
  if (dialogue) body.splice(Math.floor(body.length * 0.8), 0, dialogueExercise(dialogue, ctx));
  return { exercises: [...head, ...body], itemIds: ctx.sessionIds };
}

// Unit workout: what a lesson becomes from its third play on. Three of its own words, the rest from everything
// played in the unit (what needs it most first) and two older ones, each asked once before any comes twice.
const WORKOUT_ITEMS = 10;
const WORKOUT_TASKS = 12;
function generateWorkout(node, state, opts) {
  const { rng = makeRng(), now = Date.now(), level } = opts;
  const lastSeen = (id) => state.items[id]?.last || 0;
  const mine = shuffle(node.items.filter((id) => !isNew(state, id)), rng).sort((a, b) => lastSeen(a) - lastSeen(b));
  const own = mine.slice(0, 3);
  const played = node.unit.nodes.filter((n) => state.nodes[n.id]?.level > 0 && ['lesson', 'read', 'kanji'].includes(n.kind));
  const pool = new Set(played.flatMap((n) => [...n.items, ...(n.readWords || [])]));
  const older = pickReview(state, [...pool, ...node.items], 2, rng, now);
  const unit = pickReview(state, node.items, WORKOUT_ITEMS - own.length - older.length, rng, now, { fill: true, pool });
  // A unit that has just begun has little else to mix in: more of the lesson's own words then.
  const ids = [...own, ...unit, ...older];
  ids.push(...mine.slice(3, 3 + Math.max(0, WORKOUT_ITEMS - ids.length)));
  if (ids.length < 6) return null; // not enough met yet: the lesson itself
  const ctx = context({ state, sessionIds: ids, level, rng, now, canListen: opts.canListen !== false, canSpeak: !!opts.canSpeak, advanced: true });
  const list = [];
  for (let n = 0; n < Math.max(ids.length, WORKOUT_TASKS - 1); n++) {
    const item = ITEMS.get(ids[n % ids.length]);
    list.push(buildExercise(item, questionType(item, 'any', ctx), ctx));
  }
  list.push(...recallExercises(ids, state, 1, rng, ctx));
  if (LANG === 'ja') ensureReading(list, ctx, state);
  raiseProduction(list, ctx);
  const exercises = spread(list, rng);
  const match = matchExercise(shuffle(ids, rng), ctx);
  if (match) exercises.splice(Math.floor(exercises.length * 0.6), 0, match);
  const dialogue = ctx.canListen ? lessonDialogue(node, state, rng, now) : null;
  if (dialogue) exercises.splice(Math.floor(exercises.length * 0.8), 0, dialogueExercise(dialogue, ctx));
  return { exercises, itemIds: ids };
}

// Story node: two of the unit's conversations (heard longest ago first), with questions about each.
export const STORY_TALKS = 2;
function generateStory(node, state, { rng = makeRng() } = {}) {
  const ctx = { rng };
  // Two different questions per conversation when it has them: the second after the first is answered.
  const ask = (id) => {
    const qs = ITEMS.get(id).questions;
    return qs?.length > 1 ? shuffle(qs, rng).slice(0, 2).map((q) => dialogueExercise(id, ctx, q)) : [dialogueExercise(id, ctx)];
  };
  const heard = state.heard || {};
  const talks = shuffle(node.items, rng).sort((a, b) => (heard[a] || 0) - (heard[b] || 0)).slice(0, STORY_TALKS);
  return { exercises: talks.flatMap(ask), itemIds: [] };
}

// Kanji-only practice: the learner's kanji, kanji words, radicals and spotted kanji (one per character),
// most urgent first.
export function kanjiPracticeIds(state, now, count = 8) {
  const seen = new Set();
  return Object.keys(state.items)
    .filter((id) => ['kanji', 'kword', 'radical'].includes(ITEMS.get(id)?.type))
    .sort(byUrgency(state.items, now))
    .filter((id) => {
      const jp = ITEMS.get(id).jp;
      if (seen.has(jp)) return false;
      seen.add(jp);
      return true;
    })
    .slice(0, count);
}

// Kana practice: the learner's weakest characters of one script (most urgent first).
export function kanaPracticeIds(state, now, script = 'hiragana', count = 8) {
  return Object.keys(state.items)
    .filter((id) => ITEMS.get(id)?.type === 'kana' && ITEMS.get(id).script === script && !ITEMS.get(id).say)
    .sort(byUrgency(state.items, now))
    .slice(0, count);
}

// A practice session made from the learner's weakest and most overdue items.
export function generatePractice(state, { rng = makeRng(), now = Date.now(), itemIds = null, size = 10, canListen = true, canSpeak = false, gentle = false } = {}) {
  const ids = itemIds || pickReview(state, [], 8, rng, now, { peeks: true, fill: true });
  if (!ids.length) return { exercises: [], itemIds: [] };
  const ctx = context({ state, sessionIds: ids, level: gentle ? 0 : 3, rng, canListen, canSpeak, advanced: !gentle, now });
  ctx.gentle = gentle;
  const intros = ids.filter((id) => isNew(state, id)).map((id) => ({ type: 'intro', itemId: id, itemIds: [] }));
  const list = ids.map((id) => buildExercise(ITEMS.get(id), questionType(ITEMS.get(id), isNew(state, id) ? 'easy' : 'any', ctx), ctx));
  let n = 0;
  while (list.length < size - 1 && n < 20) {
    const item = ITEMS.get(ids[n % ids.length]);
    list.push(buildExercise(item, questionType(item, 'hard', ctx), ctx));
    n += 1;
  }
  if (!gentle) list.push(...recallExercises(ids, state, 1, rng, ctx));
  if (!gentle && !itemIds && CONJUGATIONS.length) {
    // One verb-form task per mixed session, about a verb the learner has met.
    const known = shuffle([...conjugationLinks().keys()].filter((id) => ctx.known(id)), rng);
    for (const id of known) {
      const variant = pick(['conjugation', 'conj-sentence'].filter((v) => allowed(v, ITEMS.get(id), ctx)), rng);
      if (variant) {
        list.push(buildExercise(ITEMS.get(id), variant, ctx));
        break;
      }
    }
  }
  if (!gentle) raiseProduction(list, ctx);
  const body = spread(list, rng);
  const match = matchExercise(ids, ctx);
  if (match) body.splice(Math.floor(body.length / 2), 0, match);
  return { exercises: [...intros, ...body], itemIds: ids };
}

// Fresh questions for items the learner got wrong or hesitated on, for the end-of-lesson retry.
export function generateRetry(itemIds, state, { rng = makeRng(), canListen = true } = {}) {
  const ctx = context({ state, sessionIds: itemIds, level: 1, rng, canListen });
  ctx.adapt = false;
  return itemIds.map((id) => ITEMS.get(id)).filter((it) => QUESTION_TYPES[it?.type])
    .map((it) => ({ ...buildExercise(it, questionType(it, 'easy', ctx), ctx), retry: true }));
}

// Test screen: a short session made only of one kind of task, from items anywhere in the course.
export const DEMO_KINDS = {
  trace: 'Trace characters', read: 'Read words', speak: 'Speak & repeat', fast: 'Fast listening',
  grammar: 'Grammar cards', dialogue: 'Dialogues', kanji: 'Kanji & clues', match: 'Match pairs',
  build: 'Build sentences', listen: 'Listening', intro: 'New word cards',
  ...(L.latin ? { dictation: 'Dictation', cloze: 'Fill the gap', translate: 'Type the meaning', article: 'Articles' } : {}),
  ...(CONJUGATIONS.length ? { conjugation: 'Verb forms' } : {}),
  ...(LANG === 'zh' ? { tone: 'Which tone?' } : {}),
  typed: 'Type from memory',
};

export function demoExercises(kind, state, { rng = makeRng() } = {}) {
  const all = [...ITEMS.values()];
  const of = (type, n) => shuffle(all.filter((i) => i.type === type && !i.peek), rng).slice(0, n);
  const ids = (list) => list.map((i) => i.id);
  // Pretend every character is known so reading tasks can be tried straight away.
  const fakeState = { ...state, items: Object.fromEntries(all.filter((i) => i.type === 'kana').map((i) => [i.id, { box: 1 }])) };
  const ctx = context({ state: fakeState, sessionIds: [], level: 3, rng, canListen: true, canSpeak: true, advanced: true });
  const make = (list, type) => list.map((it) => buildExercise(it, type, ctx));
  switch (kind) {
    case 'trace': return [...of('kana', 3), ...of('kanji', 1)].map((it) => ({ type: 'trace', itemId: it.id, itemIds: [it.id], kind: 'trace' }));
    case 'read': return make(of('word', 5), 'read');
    case 'speak': return make([...of('word', 3), ...of('sentence', 2)], 'speak');
    case 'fast': return make(of('sentence', 4), 'fast');
    case 'grammar': return Object.keys(GRAMMAR).map((g) => ({ type: 'grammar', grammarId: g, itemIds: [], kind: 'grammar' }));
    case 'dialogue': return all.filter((i) => i.type === 'dialogue').map((d) => dialogueExercise(d.id, ctx));
    case 'kanji': {
      const ks = of('kanji', 3);
      return [...ks.map((k) => ({ type: 'intro', itemId: k.id, itemIds: [] })), ...make(ks.slice(0, 2), 'meaning2kanji'), ...make(ks, 'kanji2meaning'), ...make(of('kword', 2), 'kword2reading')];
    }
    case 'match': return [matchExercise(ids(of('kanji', 5)), ctx), matchExercise(ids(of('word', 5)), ctx), matchExercise(ids(of('kana', 5)), ctx)].filter(Boolean);
    case 'build': return [...make(of('sentence', 2), 'build-jp2en'), ...make(of('sentence', 2), 'build-en2jp')];
    case 'listen': return [...make(of('word', 3), 'audio2jp'), ...make(of('sentence', 2), 'build-audio')];
    case 'dictation': return [...make(of('word', 2), 'dictation'), ...make(of('sentence', 2), 'dictation')];
    case 'cloze': return make(of('sentence', 4), 'cloze');
    case 'translate': return make(of('sentence', 4), 'type-translate');
    case 'article': return make(shuffle(all.filter((i) => articleParts(i)), rng).slice(0, 4), 'article');
    case 'conjugation': {
      // Pretend the verbs were answered, so every verb of the course can be tried.
      const linked = shuffle([...conjugationLinks().keys()], rng);
      const seenAll = { ...ctx, known: () => true };
      return linked.flatMap((id) => ['conjugation', 'conj-sentence'].filter((v) => allowed(v, ITEMS.get(id), seenAll)).map((v) => buildExercise(ITEMS.get(id), v, seenAll))).slice(0, 6);
    }
    case 'tone': {
      const seenAll = { ...ctx, known: () => true };
      return shuffle(all.filter((i) => allowed('tone', i, seenAll)), rng).slice(0, 5).map((w) => buildExercise(w, 'tone', seenAll));
    }
    case 'typed': {
      return [...make(shuffle(all.filter((i) => i.type === 'word' && recallable(i)), rng).slice(0, 3), 'recall-word'), ...make(of('sentence', 2), 'type-sentence')];
    }
    case 'intro': return of('word', 4).map((w) => ({ type: 'intro', itemId: w.id, itemIds: [], hint: true }));
    default: return [];
  }
}
