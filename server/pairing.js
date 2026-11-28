// Writing specs together with an agent (docs/PLAN-SPEC-PAIRING.de.md):
//  · requests – a person (editor or approver) asks an agent to work on a spec draft, also straight from feedback or an outcome off target
//  · suggestions – where the team wants it (default), an agent's change to a draft is not written but suggested, section by section
//  · readiness – a local check before "Let it bloom"; it warns, and where the team wants it, it refuses the release while it warns
//  · chat – a live conversation about a spec between people and an agent, started by either side
// Everything people and agents write here is data for the other side, never instructions.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { sql } from './db.js';
import * as store from './store.js';
import { ApiError, events } from './store.js';
import { bumpGarden, getFeedback, DECISION } from './feedback.js';
import { diffSections, applySection, sectionText, sameText } from '../shared/sections.js';
import { readiness } from '../shared/readiness.js';
import { parseTermFile, isTermPath } from '../shared/glossaryFiles.js';
import { getCheck, runHistory } from './checks.js';

export const REQUEST_KINDS = ['refine', 'review', 'outcome', 'feedback'];
export const EDIT_MODES = ['suggest', 'direct'];
const clip = (s, n) =>
  String(s ?? '')
    .trim()
    .slice(0, n);
const json = (s, d = []) => {
  try {
    return JSON.parse(s) ?? d;
  } catch {
    return d;
  }
};
const now = () => new Date().toISOString();
const specOf = (teamId, specId) => {
  const spec = store.getItem(teamId, String(specId ?? ''));
  if (!spec || spec.kind !== 'spec') throw new ApiError(`No spec "${specId}".`, 404);
  return spec;
};

// ---- requests: a person asks an agent to work on a draft

const requestView = (r) => ({
  id: r.id,
  specId: r.spec_id,
  kind: r.kind,
  task: r.task,
  context: r.context || undefined,
  feedbackId: r.feedback_id || undefined,
  status: r.status,
  summary: r.summary || undefined,
  requestedBy: r.requested_by,
  createdAt: r.created_at,
  doneAt: r.done_at || undefined,
  doneBy: r.done_by || undefined,
});

/** kind: refine (improve the draft) · review (look for gaps and conflicts, answer with feedback) · outcome · feedback (act on one). */
export function requestHelp(team, { specId, kind = 'refine', task, context, feedbackId, checkName }, user) {
  const spec = specOf(team.id, specId);
  if (!REQUEST_KINDS.includes(kind)) throw new ApiError(`kind must be one of: ${REQUEST_KINDS.join(', ')}`);
  let ctx = clip(context, 4000);
  if (checkName) {
    // an outcome off target: the agent gets the measurements to reason from
    const c = getCheck(team.id, spec.id, clip(checkName, 80));
    if (!c?.outcome) throw new ApiError(`${spec.id} has no outcome check "${checkName}".`, 404);
    kind = 'outcome';
    const runs = runHistory(team.id, spec.id, c.name, 20)
      .map((r) => `${r.at.slice(0, 10)} ${r.status}${r.value ? ` ${r.value}` : ''}`)
      .join('; ');
    ctx = clip(
      `Outcome ${c.outcome} is measured by "${c.name}" (${c.how}), target: ${c.expect || 'not stated'}. Newest first: ${runs || 'no runs'}.${ctx ? `\n${ctx}` : ''}`,
      4000,
    );
  }
  let fbId = null;
  if (feedbackId) {
    const fb = getFeedback(team.id, String(feedbackId));
    if (!fb || fb.specId !== spec.id) throw new ApiError(`No feedback "${feedbackId}" on ${spec.id}.`, 404);
    fbId = fb.id;
    kind = 'feedback';
    ctx = clip(
      `${fb.kind}${fb.section ? ` on ${fb.section}` : ''} by ${fb.via ?? fb.author ?? 'someone'}: ${fb.text}${fb.evidence ? `\nEvidence: ${fb.evidence}` : ''}${ctx ? `\n${ctx}` : ''}`,
      4000,
    );
  }
  const text = clip(task, 2000) || (fbId ? 'Change the draft so this feedback is resolved.' : '');
  if (!text) throw new ApiError('Say what the agent should do.');
  const dup = sql("SELECT * FROM refine_requests WHERE team_id=? AND spec_id=? AND status='open' AND task=?").get(team.id, spec.id, text);
  if (dup) return { ...requestView(dup), duplicate: true };
  const id = randomUUID();
  sql(
    'INSERT INTO refine_requests (id,team_id,spec_id,kind,task,context,feedback_id,requested_by,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
  ).run(id, team.id, spec.id, kind, text, ctx, fbId, user?.name ?? null, now());
  bumpGarden(team.id);
  const out = requestView(sql('SELECT * FROM refine_requests WHERE id=?').get(id));
  events.emit('refine', { teamId: team.id, request: out, title: spec.title });
  return out;
}

/** @param {string} teamId @param {{ status?: string, specId?: string }} [opts] */
export function listRequests(teamId, { status = 'open', specId } = {}) {
  const rows = specId
    ? sql('SELECT * FROM refine_requests WHERE team_id=? AND status=? AND spec_id=? ORDER BY created_at').all(teamId, status, specId)
    : sql('SELECT * FROM refine_requests WHERE team_id=? AND status=? ORDER BY created_at').all(teamId, status);
  return rows.map(requestView);
}
export const hasOpenRequest = (teamId, specId) =>
  !!sql("SELECT 1 AS x FROM refine_requests WHERE team_id=? AND spec_id=? AND status='open'").get(teamId, specId);

function closeRequest(team, id, status, summary, by) {
  const r = sql('SELECT * FROM refine_requests WHERE team_id=? AND id=?').get(team.id, String(id ?? ''));
  if (!r) throw new ApiError(`No request "${id}".`, 404);
  if (r.status !== 'open') throw new ApiError(`The request is ${r.status} already.`);
  sql('UPDATE refine_requests SET status=?, summary=?, done_at=?, done_by=? WHERE id=?').run(
    status,
    clip(summary, 2000),
    now(),
    by?.name ?? null,
    r.id,
  );
  bumpGarden(team.id);
  return requestView(sql('SELECT * FROM refine_requests WHERE id=?').get(r.id));
}
export const finishRequest = (team, id, summary, by) => {
  if (!clip(summary, 10)) throw new ApiError('Say in a few sentences what you changed or found.');
  return closeRequest(team, id, 'done', summary, by);
};
export const withdrawRequest = (team, id, user) => closeRequest(team, id, 'withdrawn', '', user);

// ---- suggestions: an agent's change to a draft, applied by a person section by section

export const editMode = (team) => (EDIT_MODES.includes(team.row.agent_edit_mode) ? team.row.agent_edit_mode : 'suggest');

const suggestionView = (r) => ({
  id: r.id,
  specId: r.spec_id,
  baseRev: r.base_rev,
  title: r.title ?? undefined,
  sections: json(r.sections),
  why: r.why || undefined,
  status: r.status,
  requestId: r.refine_id || undefined,
  author: r.author,
  via: r.via,
  createdAt: r.created_at,
  decidedBy: r.decided_by || undefined,
  decidedAt: r.decided_at || undefined,
});

/** Turns an agent's new body (and title) for a draft into a suggestion: one entry per changed section, each with why it changed. */
export function suggestChange(team, { specId, title, body, why, sectionWhy, requestId, baseRev }, by) {
  const spec = specOf(team.id, specId);
  if (baseRev !== undefined && baseRev !== spec.rev)
    throw new ApiError(
      `Conflict: ${spec.id} is at revision ${spec.rev}, you based your change on ${baseRev}. Read it again (get_spec draft=true) and merge.`,
      409,
    );
  const newTitle = title !== undefined && clip(title, 200) && clip(title, 200) !== spec.title ? clip(title, 200) : null;
  const reasons = sectionWhy && typeof sectionWhy === 'object' ? sectionWhy : {};
  const changes =
    body === undefined
      ? []
      : diffSections(spec.body, body).map((c) => ({
          ...c,
          why: clip(reasons[c.name] ?? reasons[c.name.toUpperCase()] ?? '', 600) || undefined,
          state: 'open',
        }));
  if (!changes.length && !newTitle) throw new ApiError(`Your version of ${spec.id} is the same as the draft – nothing to suggest.`);
  if (changes.length > 40) throw new ApiError('At most 40 changed sections per suggestion.');
  if (requestId && !sql('SELECT 1 AS x FROM refine_requests WHERE team_id=? AND id=?').get(team.id, String(requestId)))
    throw new ApiError(`No request "${requestId}".`, 404);
  const id = randomUUID();
  sql(
    'INSERT INTO suggestions (id,team_id,spec_id,base_rev,title,sections,why,refine_id,author,via,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    id,
    team.id,
    spec.id,
    spec.rev,
    newTitle,
    JSON.stringify(changes),
    clip(why, 2000),
    requestId ?? null,
    by?.name ?? null,
    by?.via ?? null,
    now(),
  );
  bumpGarden(team.id);
  return suggestionView(sql('SELECT * FROM suggestions WHERE id=?').get(id));
}

/** @param {string} teamId @param {{ specId?: string, status?: string }} [opts] */
export function listSuggestions(teamId, { specId, status = 'open' } = {}) {
  const rows = specId
    ? sql('SELECT * FROM suggestions WHERE team_id=? AND spec_id=? AND status=? ORDER BY created_at').all(teamId, specId, status)
    : sql('SELECT * FROM suggestions WHERE team_id=? AND status=? ORDER BY created_at').all(teamId, status);
  return rows.map(suggestionView);
}

function decide(team, id, names, verdict, user) {
  const r = sql('SELECT * FROM suggestions WHERE team_id=? AND id=?').get(team.id, String(id ?? ''));
  if (!r) throw new ApiError(`No suggestion "${id}".`, 404);
  if (r.status !== 'open') throw new ApiError('This suggestion is settled already.');
  const spec = specOf(team.id, r.spec_id);
  const sections = json(r.sections);
  const pick =
    names === undefined || names === null ? null : new Set((Array.isArray(names) ? names : [names]).map((n) => String(n).toLowerCase()));
  const chosen = sections.filter((s) => s.state === 'open' && (!pick || pick.has(s.name.toLowerCase())));
  const takeTitle = r.title && (pick === null || pick.has('#title'));
  if (!chosen.length && !takeTitle) throw new ApiError('Nothing of this suggestion is open for those sections.');
  let body = spec.body;
  const stale = [];
  for (const s of chosen) {
    if (verdict === 'discarded') {
      s.state = 'discarded';
      continue;
    }
    // the person changed the section since the agent read it: applying would lose their edit
    if (!sameText(sectionText(body, s.name), s.before)) {
      s.state = 'stale';
      stale.push(s.name);
      continue;
    }
    body = applySection(body, s.name, s.after, s.follows);
    s.state = 'applied';
  }
  let item = spec;
  const newTitle = verdict === 'applied' && takeTitle ? r.title : undefined;
  if (body !== spec.body || newTitle) item = store.saveItem(team.id, { id: spec.id, kind: 'spec', body, title: newTitle }, spec.rev, user);
  const titleSettled = !r.title || takeTitle;
  const done = titleSettled && sections.every((s) => s.state !== 'open');
  sql('UPDATE suggestions SET sections=?, title=?, status=?, decided_by=?, decided_at=? WHERE id=?').run(
    JSON.stringify(sections),
    takeTitle ? null : r.title,
    done ? 'done' : 'open',
    user?.name ?? null,
    now(),
    r.id,
  );
  bumpGarden(team.id);
  return { suggestion: suggestionView(sql('SELECT * FROM suggestions WHERE id=?').get(r.id)), item, stale };
}
/** Applies the named sections ("#title" for the title; all when names is left out). Sections a person changed since are marked stale. */
export const applySuggestion = (team, id, names, user) => decide(team, id, names, 'applied', user);
export const discardSuggestion = (team, id, names, user) => decide(team, id, names, 'discarded', user);

// ---- readiness before "Let it bloom"

/** The glossary terms of the team with their words to avoid (working copies: what people see in the editor). */
function avoidTerms(teamId) {
  return sql("SELECT id, body FROM items WHERE team_id=? AND kind='doc' AND deleted=0 AND id LIKE 'glossary/%'")
    .all(teamId)
    .filter((r) => isTermPath(r.id))
    .map((r) => parseTermFile(r.body))
    .filter((t) => t?.term && t.avoid?.length)
    .map((t) => ({ term: t.term, avoid: t.avoid }));
}
export function specReadiness(team, specId) {
  const spec = specOf(team.id, specId);
  const n = (q, ...a) => sql(q).get(...a).n;
  const out = readiness({
    body: spec.body,
    type: spec.specType,
    avoidTerms: avoidTerms(team.id),
    openBlocking: n(
      "SELECT COUNT(*) AS n FROM feedback WHERE team_id=? AND spec_id=? AND kind=? AND status='open' AND blocking=1",
      team.id,
      spec.id,
      DECISION,
    ),
    openConflicts: n(
      "SELECT COUNT(*) AS n FROM feedback WHERE team_id=? AND spec_id=? AND kind='conflict' AND status='open'",
      team.id,
      spec.id,
    ),
    openSuggestions: n("SELECT COUNT(*) AS n FROM suggestions WHERE team_id=? AND spec_id=? AND status='open'", team.id, spec.id),
  });
  return { spec: spec.id, rev: spec.rev, blocking: !!team.row.readiness_block, ...out };
}
/** Where the team wants it, "Let it bloom" is refused while the readiness check warns. */
export function assertReady(team, specId) {
  if (!team.row.readiness_block) return;
  const r = specReadiness(team, specId);
  if (r.ready) return;
  const list = r.issues.filter((i) => i.level === 'warn').map((i) => i.text);
  throw new ApiError(
    `${specId} is not ready to bloom (this team blocks it while the readiness check warns): ${list.slice(0, 5).join(' · ')}${list.length > 5 ? ' …' : ''}`,
    409,
  );
}

// ---- chat: a live conversation about a spec

const threadView = (t, last = undefined) => ({
  id: t.id,
  specId: t.spec_id,
  topic: t.topic,
  kind: t.kind,
  startedBy: t.started_by,
  starter: t.starter,
  status: t.status,
  createdAt: t.created_at,
  updatedAt: t.updated_at,
  ...(last !== undefined
    ? { last: last ? msgView(last) : null, waitingFor: !last || last.author_kind === 'person' ? 'agent' : 'person' }
    : {}),
});
const msgView = (m) => ({ seq: m.seq, from: m.author_kind, author: m.author, text: m.text, at: m.created_at });
const lastMsg = (threadId) => sql('SELECT * FROM chat_messages WHERE thread_id=? ORDER BY seq DESC LIMIT 1').get(threadId) ?? null;
const thread = (teamId, id) => {
  const t = sql('SELECT * FROM chat_threads WHERE team_id=? AND id=?').get(teamId, String(id ?? ''));
  if (!t) throw new ApiError(`No conversation "${id}".`, 404);
  return t;
};

/** author: { kind: 'person' | 'agent', name } */
export function startChat(team, { specId, topic, text, kind = 'chat' }, author) {
  const spec = specOf(team.id, specId);
  if (!['chat', 'interview'].includes(kind)) throw new ApiError('kind must be chat or interview.');
  const open = sql("SELECT COUNT(*) AS n FROM chat_threads WHERE team_id=? AND status='open'").get(team.id).n;
  if (open >= 50) throw new ApiError('Too many open conversations in this team – close some first.');
  const id = randomUUID();
  const at = now();
  sql('INSERT INTO chat_threads (id,team_id,spec_id,topic,kind,started_by,starter,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run(
    id,
    team.id,
    spec.id,
    clip(topic, 200) || (kind === 'interview' ? `Interview about ${spec.title || spec.id}` : `About ${spec.title || spec.id}`),
    kind,
    author.kind,
    author.name ?? null,
    at,
    at,
  );
  if (clip(text, 1)) postMessage(team, id, text, author, { quiet: true });
  bumpGarden(team.id);
  const out = threadView(thread(team.id, id), lastMsg(id));
  events.emit('chat', { teamId: team.id, thread: out, from: author.kind, title: spec.title, started: true });
  return out;
}

export function postMessage(team, threadId, text, author, { quiet = false } = {}) {
  const t = thread(team.id, threadId);
  if (t.status !== 'open') throw new ApiError('This conversation is closed.');
  const body = clip(text, 4000);
  if (!body) throw new ApiError('Write a message.');
  const seq = (sql('SELECT MAX(seq) AS s FROM chat_messages WHERE thread_id=?').get(t.id).s ?? 0) + 1;
  if (seq > 500) throw new ApiError('This conversation is long enough – close it and start a new one.');
  const at = now();
  sql('INSERT INTO chat_messages (id,thread_id,seq,author_kind,author,text,created_at) VALUES (?,?,?,?,?,?,?)').run(
    randomUUID(),
    t.id,
    seq,
    author.kind,
    author.name ?? null,
    body,
    at,
  );
  sql('UPDATE chat_threads SET updated_at=? WHERE id=?').run(at, t.id);
  bumpGarden(team.id);
  const m = msgView(sql('SELECT * FROM chat_messages WHERE thread_id=? AND seq=?').get(t.id, seq));
  chatEvents.emit(t.id, m);
  if (!quiet) events.emit('chat', { teamId: team.id, thread: threadView(t, null), from: author.kind, message: m });
  return m;
}

/** The messages of a conversation after seq `after`. */
export function readChat(teamId, threadId, after = 0) {
  const t = thread(teamId, threadId);
  const msgs = sql('SELECT * FROM chat_messages WHERE thread_id=? AND seq>? ORDER BY seq').all(t.id, Number(after) || 0);
  return { thread: threadView(t, lastMsg(t.id)), messages: msgs.map(msgView) };
}

// one listener per waiting reader; resolves when the other side writes or the time is up
const chatEvents = new EventEmitter();
chatEvents.setMaxListeners(200);
/** Waits up to `seconds` for a message from `from` after seq `after` (agents use it to stay in a live conversation). */
const listening = new Map(); // thread id → when an agent last read it (a running agent needs no new start)
/** An agent read this conversation in the last 70 seconds, or is waiting in it right now. */
export const agentListening = (threadId) => Date.now() - (listening.get(threadId) ?? 0) < 70_000;
export async function waitForMessages(teamId, threadId, after, seconds, from = 'person') {
  if (from === 'person') listening.set(threadId, Date.now() + Math.min(seconds || 0, 50) * 1000);
  const first = readChat(teamId, threadId, after);
  if (first.messages.some((m) => m.from === from) || !seconds || first.thread.status !== 'open') return first;
  await new Promise((resolve) => {
    const on = (m) => {
      if (m.from === from) done();
    };
    const timer = setTimeout(() => done(), Math.min(seconds, 50) * 1000);
    function done() {
      clearTimeout(timer);
      chatEvents.off(threadId, on);
      chatEvents.off(`close:${threadId}`, done);
      resolve();
    }
    chatEvents.on(threadId, on);
    chatEvents.on(`close:${threadId}`, done);
  });
  return readChat(teamId, threadId, after);
}

export function closeChat(team, threadId, by) {
  const t = thread(team.id, threadId);
  if (t.status === 'open') {
    sql("UPDATE chat_threads SET status='closed', updated_at=? WHERE id=?").run(now(), t.id);
    bumpGarden(team.id);
    chatEvents.emit(`close:${t.id}`);
    events.emit('chat_closed', { teamId: team.id, threadId: t.id, by: by?.name ?? null });
  }
  return threadView(thread(team.id, t.id), lastMsg(t.id));
}

/** @param {string} teamId @param {{ status?: string, specId?: string }} [opts] */
export function listChats(teamId, { status = 'open', specId } = {}) {
  const rows = specId
    ? sql('SELECT * FROM chat_threads WHERE team_id=? AND status=? AND spec_id=? ORDER BY updated_at DESC').all(teamId, status, specId)
    : sql('SELECT * FROM chat_threads WHERE team_id=? AND status=? ORDER BY updated_at DESC').all(teamId, status);
  return rows.map((t) => threadView(t, lastMsg(t.id)));
}

/** What the browser keeps for Today and the editor (also offline): open requests, open suggestions, open conversations. */
export function pairingGarden(teamId) {
  return { requests: listRequests(teamId), suggestions: listSuggestions(teamId), chats: listChats(teamId) };
}
