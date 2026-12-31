// The extra conversations of every course (content/talks.js): complete, and attached to a unit that exists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTalks } from '../app/js/content/talks.js';

const PACKS = { ja: ['../app/js/content/units.js', '../app/js/content/ja-talks.js'], ...Object.fromEntries(['zh', 'fr', 'es', 'en'].map((c) => [c, [`../app/js/content/${c}/units.js`, `../app/js/content/${c}/talks.js`]])) };

for (const [code, [unitsFile, talksFile]] of Object.entries(PACKS)) {
  test(`${code}: two or more extra conversations per unit, each with lines, meanings and two questions`, async () => {
    const { SECTIONS_DATA } = await import(unitsFile);
    const { TALKS } = await import(talksFile);
    const units = parseTalks(TALKS);
    const ids = SECTIONS_DATA.flatMap((s) => s.units.map((u) => `${s.id}-${u.id}`));
    assert.deepEqual(Object.keys(units).filter((id) => !ids.includes(id)), [], 'unknown units');
    for (const id of ids) assert.ok(units[id]?.length >= 2, `${id}: conversations`);
    for (const talk of Object.values(units).flat()) {
      assert.ok(talk.title && talk.lines.length >= 3, talk.id);
      for (const l of talk.lines) assert.ok(l.jp && l.en && !/[=|]/.test(l.jp + l.en), `${talk.id}: ${l.jp}`);
      assert.equal(talk.questions.length, 2, talk.id);
      for (const q of talk.questions) assert.ok(q.question && q.options.length === 3 && new Set(q.options).size === 3, `${talk.id}: ${q.question}`);
    }
  });
}
