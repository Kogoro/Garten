// Is a spec ready to bloom? A local check without AI, shared by the browser (shown next to "Let it bloom", also offline) and the
// server (check_readiness for agents, and the team setting that refuses "Let it bloom" while it warns).
// warn = an agent will probably have to ask or guess · info = worth a look, never blocks.
import { specCriteria, specOutcomes } from './criteria.js';
import { avoidHits } from './glossaryFiles.js';
import { splitSections } from './sections.js';

/** Words that make a criterion hard to check unless a number says how much (English and German). */
export const VAGUE_WORDS = [
  'fast',
  'quick',
  'quickly',
  'easy',
  'easily',
  'simple',
  'user-friendly',
  'intuitive',
  'robust',
  'scalable',
  'efficient',
  'appropriate',
  'reasonable',
  'as needed',
  'if possible',
  'etc',
  'schnell',
  'einfach',
  'benutzerfreundlich',
  'intuitiv',
  'performant',
  'angemessen',
  'sinnvoll',
  'möglichst',
  'ggf',
  'usw',
];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const VAGUE = new RegExp(`(^|[^\\p{L}])(${VAGUE_WORDS.map(esc).join('|')})(?![\\p{L}])`, 'iu');
const MEASURED = /\d|[<>≤≥]|\b(at most|at least|within|höchstens|mindestens|innerhalb)\b/i;

/**
 * @param {{ body: string, type?: string, avoidTerms?: { term: string, avoid?: string[] }[], openBlocking?: number, openConflicts?: number,
 *   openSuggestions?: number }} input
 * @returns {{ ready: boolean, warnings: number, issues: { level: 'warn' | 'info', code: string, text: string, section?: string }[] }}
 */
export function readiness({ body, type = 'feature', avoidTerms = [], openBlocking = 0, openConflicts = 0, openSuggestions = 0 }) {
  const issues = [];
  const warn = (code, text, section) => issues.push({ level: 'warn', code, text, ...(section ? { section } : {}) });
  const info = (code, text, section) => issues.push({ level: 'info', code, text, ...(section ? { section } : {}) });
  const criteria = specCriteria(body);
  const outcomes = specOutcomes(body);
  if (!criteria.length)
    warn(
      'no_criteria',
      'No requirements (R1 …) or acceptance criteria: agents cannot report against anything and may build something else.',
    );
  for (const c of criteria) {
    const m = VAGUE.exec(c.text);
    if (m && !MEASURED.test(c.text)) warn('vague', `${c.id} is hard to check: “${m[2]}” – say how much or how it is measured.`, c.section);
  }
  if (type === 'feature' && !outcomes.length)
    warn('no_outcomes', 'No outcomes: nobody can tell later whether the feature had the effect it was built for.', 'OUTCOMES');
  for (const o of outcomes)
    if (!MEASURED.test(o.text))
      info('outcome_unmeasured', `${o.id} has no number or comparison – what value counts as reached?`, o.section);
  const seen = new Set();
  for (const h of avoidHits(body, avoidTerms)) {
    const k = h.word.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    warn('avoid_word', `“${h.word}” is a word to avoid – the glossary says “${h.term}”.`);
  }
  for (const s of splitSections(body)) if (s.name && !s.text) info('empty_section', `## ${s.name} is empty.`, s.name);
  if (openBlocking)
    warn(
      'open_decisions',
      `${openBlocking} question${openBlocking === 1 ? '' : 's'} of an agent wait${openBlocking === 1 ? 's' : ''} for an answer.`,
    );
  if (openConflicts) warn('open_conflicts', `${openConflicts} open conflict${openConflicts === 1 ? '' : 's'} reported on this spec.`);
  if (openSuggestions)
    info('open_suggestions', `${openSuggestions} suggestion${openSuggestions === 1 ? '' : 's'} of an agent not applied or discarded yet.`);
  const warnings = issues.filter((i) => i.level === 'warn').length;
  return { ready: warnings === 0, warnings, issues };
}
