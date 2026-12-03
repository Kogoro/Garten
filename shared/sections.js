// A spec body as sections ("## NAME" … up to the next "## "), so an agent's change can be shown, applied or discarded one section
// at a time. Pure functions, shared by server and browser. Headings inside code fences do not count.

const H2 = /^##\s+(.+?)\s*#*\s*$/;
const FENCE = /^\s*```/;

/** [{ name, text }]: name '' is the text before the first heading. text has no heading line and no surrounding blank lines. */
export function splitSections(md) {
  const out = [{ name: '', lines: [] }];
  let fence = false;
  for (const line of String(md ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')) {
    if (FENCE.test(line)) fence = !fence;
    const m = !fence && H2.exec(line);
    if (m) out.push({ name: m[1], lines: [] });
    else out[out.length - 1].lines.push(line);
  }
  return out.map((s) => ({ name: s.name, text: s.lines.join('\n').trim() })).filter((s, i) => i > 0 || s.text); // no empty intro
}

/** Back to Markdown: the intro, then "## NAME" and its text per section. */
export function joinSections(list) {
  return (
    list
      .map((s) => (s.name ? `## ${s.name}\n\n${s.text}`.trimEnd() : s.text))
      .filter((x) => x !== '')
      .join('\n\n') + '\n'
  );
}

const norm = (s) =>
  String(s ?? '')
    .replace(/\s+$/gm, '')
    .trim();

/**
 * What changed from one body to another, section by section: [{ name, before, after }]. A section that is new has before null,
 * one that is gone has after null. Sections are matched by name (case-insensitive).
 */
export function diffSections(before, after) {
  const A = splitSections(before);
  const B = splitSections(after);
  const key = (n) => n.trim().toLowerCase();
  const inA = new Map(A.map((s) => [key(s.name), s]));
  const inB = new Map(B.map((s) => [key(s.name), s]));
  const out = [];
  B.forEach((s, i) => {
    const a = inA.get(key(s.name));
    // a new section remembers the section it follows, so applying it puts it in the same place
    if (!a) out.push({ name: s.name, before: null, after: s.text, ...(i > 0 ? { follows: B[i - 1].name } : {}) });
    else if (norm(a.text) !== norm(s.text)) out.push({ name: a.name, before: a.text, after: s.text });
  });
  for (const s of A) if (!inB.has(key(s.name))) out.push({ name: s.name, before: s.text, after: null });
  return out;
}

/** The text of one section of a body, or null when the body has no such section. */
export function sectionText(md, name) {
  const s = splitSections(md).find((x) => x.name.trim().toLowerCase() === String(name).trim().toLowerCase());
  return s ? s.text : null;
}

/**
 * Puts one section's text into a body: replaces it, removes it when text is null, and inserts it when it is new – after the
 * section `follows` when the body has it, otherwise at the end.
 */
export function applySection(md, name, text, follows = undefined) {
  const list = splitSections(md);
  const i = list.findIndex((x) => x.name.trim().toLowerCase() === String(name).trim().toLowerCase());
  if (text === null) {
    if (i >= 0) list.splice(i, 1);
  } else if (i >= 0) list[i] = { name: list[i].name, text: String(text).trim() };
  else if (!name) list.unshift({ name: '', text: String(text).trim() });
  else {
    const at = follows === undefined ? -1 : list.findIndex((x) => x.name.trim().toLowerCase() === String(follows).trim().toLowerCase());
    list.splice(at >= 0 ? at + 1 : list.length, 0, { name, text: String(text).trim() });
  }
  return joinSections(list);
}

/** Same text, ignoring trailing spaces and surrounding blank lines. */
export const sameText = (a, b) => (a === null || b === null ? a === b : norm(a) === norm(b));
