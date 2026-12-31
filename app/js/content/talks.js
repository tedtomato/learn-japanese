// The extra conversations of a course, written as plain text so many of them stay easy to read and edit:
//   # section-unit      the unit they belong to
//   ## Title            a new conversation; its lines alternate between the two speakers
//   sentence = meaning
//   ? question | right answer | wrong | wrong
// Ids count per unit (d-more-<unit>-1, -2…): add new conversations at the end of a unit.
export function parseTalks(text) {
  const units = {};
  let unit = null;
  let talk = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('## ')) {
      const n = units[unit].length + 1;
      // The speakers swap roles from one conversation to the next.
      talk = { id: `d-more-${unit}-${n}`, title: line.slice(3), cast: n % 2 ? ['woman', 'woman2'] : ['woman2', 'woman'], lines: [], questions: [] };
      units[unit].push(talk);
    } else if (line.startsWith('# ')) {
      unit = line.slice(2);
      units[unit] = [];
    } else if (line.startsWith('? ')) {
      const [question, ...options] = line.slice(2).split('|').map((x) => x.trim());
      talk.questions.push({ question, options });
    } else {
      const [jp, en] = line.split(' = ');
      talk.lines.push({ who: talk.lines.length % 2, jp, en });
    }
  }
  return units;
}

// Adds them to the course: to its DIALOGUES and to the units' lists.
export function addTalks(sections, dialogues, text) {
  const units = parseTalks(text);
  for (const s of sections) {
    for (const u of s.units) {
      for (const { id, ...d } of units[`${s.id}-${u.id}`] || []) {
        dialogues[id] = { ...d, question: d.questions[0].question, options: d.questions[0].options };
        u.dialogues = [...(u.dialogues || []), id];
      }
    }
  }
}
