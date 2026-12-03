import { randomUUID } from 'node:crypto';
import { sql, REPORTS_KEPT } from './db.js';
import * as store from './store.js';
import { ApiError } from './store.js';
import { bumpGarden, DECISION } from './feedback.js';
import { listChecks, summarize, checksBySpec } from './checks.js';
import { specCriteria, findCriterion } from '../shared/criteria.js';
import { activeClaims } from './agents.js';
import { ruleSnapshot, rulesChanged } from '../shared/guardrails.js';
import { steeringOf } from './steering.js';
import { effectiveRules } from './sharing.js';
import { listRequests, listChats, editMode } from './pairing.js';

export const REPORT_STATUSES = ['implemented', 'partial', 'blocked', 'in_progress'];
export const CRITERION_STATUSES = ['met', 'deviating', 'open'];
export const EVIDENCE_KINDS = ['commit', 'pr', 'test', 'ci', 'url', 'other'];

const json = (s) => {
  try {
    return JSON.parse(s) ?? [];
  } catch {
    return [];
  }
};
const checksOf = (teamId, specId) => listChecks(teamId, { specId });
/** Criteria that name checks get the current state of those checks; "verified" means every named check passes right now. */
function enrich(criteria, checks) {
  const byName = new Map((checks ?? []).map((c) => [c.name, c]));
  const out = criteria.map((c) => {
    if (!c.checks?.length) return { ...c, verified: false };
    const states = c.checks.map((n) => ({ name: n, state: byName.get(n)?.state ?? 'retired' }));
    return { ...c, checkStates: states, verified: c.status === 'met' && states.every((x) => x.state === 'passing') };
  });
  // every met criterion lands in exactly one bucket: verified + claimed + failing + stale = met
  // (stale also covers checks that never ran and checks that were retired since the report)
  const met = out.filter((c) => c.status === 'met');
  const bucket = (c) =>
    c.verified ? 'verified' : !c.checks?.length ? 'claimed' : c.checkStates.some((x) => x.state === 'failing') ? 'failing' : 'stale';
  const verification = { met: met.length, verified: 0, claimed: 0, failing: 0, stale: 0 };
  for (const c of met) verification[bucket(c)] += 1;
  return { criteria: out, verification };
}
const snap = (s) => {
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
};
/** What a person said about an "implemented" report: accepted, or sent back with a note. null while nobody reviewed it. */
const reviewOf = (r) =>
  r.review
    ? { verdict: r.review, note: r.review_note || undefined, criteria: json(r.review_criteria), by: r.reviewed_by, at: r.reviewed_at }
    : null;
const view = (r, checks) => {
  const e = enrich(json(r.criteria), checks);
  return {
    guardrails: snap(r.guardrails),
    id: r.id,
    specId: r.spec_id,
    specVersion: r.spec_version,
    status: r.status,
    summary: r.summary,
    criteria: e.criteria,
    verification: e.verification,
    evidence: json(r.evidence),
    deviations: r.deviations,
    author: r.author,
    via: r.via,
    createdAt: r.created_at,
    review: reviewOf(r),
  };
};
const clip = (s, n) =>
  String(s ?? '')
    .trim()
    .slice(0, n);

/**
 * The rules a team's agents follow ([] when none): the inherited rules of its parent teams (ids KEY/Gn, at the pinned foundation
 * versions) and the team's own released rule files in docs/guardrails/.
 */
export async function releasedRules(team) {
  try {
    return await effectiveRules(team);
  } catch {
    return [];
  }
}

/** { SPEC-1: [rule …] }: implemented specs whose report predates rules that are new or reworded since. Pass latestReports when it is at hand already. */
export async function guardrailDrift(team, latest = null) {
  const rules = await releasedRules(team);
  if (!rules.length) return {};
  const out = {};
  for (const [id, r] of Object.entries(latest ?? latestReports(team.id))) {
    const changed = rulesChanged(rules, r.guardrails);
    if (changed.length) out[id] = changed;
  }
  return out;
}

/** The criteria of a released spec version (requirements and acceptance criteria), or null when the file cannot be read. */
export async function releasedCriteria(team, specId, version) {
  try {
    return specCriteria(await store.readReleasedSpec(team, specId, version));
  } catch {
    return null;
  }
}

/** An agent reports what it built for a released spec version: status, each acceptance criterion, evidence, deviations. Reports are append-only;
 * the newest REPORTS_KEPT per spec are kept (the newest is the current state and carries the guardrails drift is measured against).
 * The spec's own criteria are the checklist: every one of them is in the report – the agent's entries are matched to them,
 * criteria it left out are added as "open", and "implemented" needs every one of them met or deviating. */
export async function addReport(team, { specId, version, status, summary, criteria, evidence, deviations }, by) {
  const spec = store.getItem(team.id, specId);
  if (!spec || spec.kind !== 'spec') throw new ApiError(`No spec "${specId}".`, 404);
  if (spec.status !== 'approved')
    throw new ApiError(`${specId} is not released – there is nothing to report against. Work only from released specs.`);
  const v = version === undefined || version === null ? spec.version : Number(version);
  if (!Number.isInteger(v) || v < 1 || v > spec.version)
    throw new ApiError(`version must be a released version of ${specId} (1–${spec.version}).`);
  if (!REPORT_STATUSES.includes(status)) throw new ApiError(`status must be one of: ${REPORT_STATUSES.join(', ')}`);
  const sum = clip(summary, 4000);
  if (!sum) throw new ApiError('Write a short summary of what you did.');
  if (criteria !== undefined && !Array.isArray(criteria)) throw new ApiError('criteria must be a list.');
  if (evidence !== undefined && !Array.isArray(evidence)) throw new ApiError('evidence must be a list.');
  if ((criteria ?? []).length > 60) throw new ApiError('At most 60 criteria per report.');
  if ((evidence ?? []).length > 30) throw new ApiError('At most 30 evidence entries per report.');
  const specChecks = listChecks(team.id, { specId });
  const known = new Set(specChecks.filter((c) => !c.outcome).map((c) => c.name));
  const outcomeChecks = new Set(specChecks.filter((c) => c.outcome).map((c) => c.name));
  const own = (await releasedCriteria(team, specId, v)) ?? [];
  const used = new Map();
  const crit = (criteria ?? []).map((c) => {
    const st = c?.status ?? 'met';
    const target = own.length ? findCriterion(own, c) : null;
    if (c?.id && own.length && !target)
      throw new ApiError(
        `${specId} v${v} has no criterion "${clip(c.id, 20)}". Its criteria: ${own.map((x) => x.id).join(', ')} (get_criteria).`,
      );
    const text = clip(c?.text, 400) || target?.text || '';
    if (!text) throw new ApiError('Every criterion needs its text (quote it from the spec) or its id (get_criteria).');
    if (!CRITERION_STATUSES.includes(st)) throw new ApiError(`criterion status must be one of: ${CRITERION_STATUSES.join(', ')}`);
    if (target) {
      if (used.has(target.id))
        throw new ApiError(
          `"${text.slice(0, 60)}" and "${used.get(target.id).slice(0, 60)}" are both ${target.id} – report each criterion once.`,
        );
      used.set(target.id, text);
    }
    const note = clip(c?.note, 600);
    if (c?.checks !== undefined && !Array.isArray(c.checks)) throw new ApiError('checks must be a list of check names.');
    const names = [...new Set((c?.checks ?? []).map((n) => clip(n, 80)).filter(Boolean))].slice(0, 8);
    for (const n of names)
      if (outcomeChecks.has(n))
        throw new ApiError(
          `"${n}" measures an outcome of ${specId}, not a criterion: outcomes are measured once the spec is in use and are not part of the report.`,
        );
      else if (!known.has(n))
        throw new ApiError(
          `Criterion "${text.slice(0, 60)}" names the check "${n}", which ${specId} does not have. Register it first (register_check)${known.size ? `; known: ${[...known].join(', ')}` : ''}.`,
        );
    return {
      ...(target ? { id: target.id } : {}),
      text,
      status: st,
      ...(note ? { note } : {}),
      ...(names.length ? { checks: names } : {}),
    };
  });
  const evid = (evidence ?? []).map((e) => {
    const ref = clip(e?.ref, 400);
    const kind = e?.kind ?? 'other';
    if (!ref) throw new ApiError('Every evidence entry needs a ref (commit hash, PR URL, test name …).');
    if (!EVIDENCE_KINDS.includes(kind)) throw new ApiError(`evidence kind must be one of: ${EVIDENCE_KINDS.join(', ')}`);
    const note = clip(e?.note, 400);
    return { kind, ref, ...(note ? { note } : {}) };
  });
  const dev = clip(deviations, 4000);
  if (status === 'implemented' && crit.some((c) => c.status === 'open'))
    throw new ApiError('A report with open criteria is "partial", not "implemented".');
  const missing = own.filter((c) => !used.has(c.id));
  if (status === 'implemented' && missing.length) {
    throw new ApiError(
      `"implemented" covers every criterion of ${specId} v${v}, but the report leaves out ${missing.length}: ${missing
        .slice(0, 12)
        .map((c) => `${c.id} "${c.text.slice(0, 80)}"`)
        .join('; ')}${missing.length > 12 ? ' …' : ''}. Report each as met or deviating (quote it or pass its id), or report "partial".`,
    );
  }
  // the spec's order, then whatever the agent added that the spec does not list
  const byId = new Map(crit.filter((c) => c.id).map((c) => [c.id, c]));
  const all = own.length
    ? [
        ...own.map((c) => byId.get(c.id) ?? { id: c.id, text: c.text, status: 'open', note: 'Not in the report.', missing: true }),
        ...crit.filter((c) => !c.id),
      ]
    : crit;
  if (all.length > 80) all.length = 80;
  const id = randomUUID();
  const rules = ruleSnapshot(await releasedRules(team));
  sql(
    'INSERT INTO reports (id,team_id,spec_id,spec_version,status,summary,criteria,evidence,deviations,author,author_id,via,created_at,guardrails) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    id,
    team.id,
    specId,
    v,
    status,
    sum,
    JSON.stringify(all),
    JSON.stringify(evid),
    dev,
    by?.name ?? null,
    by?.id ?? null,
    by?.via ?? null,
    new Date().toISOString(),
    JSON.stringify(rules),
  );
  sql(
    'DELETE FROM reports WHERE team_id=? AND spec_id=? AND rowid NOT IN (SELECT rowid FROM reports WHERE team_id=? AND spec_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?)',
  ).run(team.id, specId, team.id, specId, REPORTS_KEPT);
  bumpGarden(team.id);
  return {
    ...view(sql('SELECT * FROM reports WHERE id=?').get(id), checksOf(team.id, specId)),
    notReported: missing.map((c) => c.id),
    extra: crit.filter((c) => !c.id).length,
    specCriteria: own.length,
  };
}

/** @param {string} teamId @param {{ specId?: string, limit?: number }} [opts] */
export function listReports(teamId, { specId, limit = REPORTS_KEPT } = {}) {
  const rows = specId
    ? sql('SELECT * FROM reports WHERE team_id=? AND spec_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(teamId, specId, limit)
    : sql('SELECT * FROM reports WHERE team_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(teamId, limit);
  const bySpec = checksBySpec(teamId);
  return rows.map((r) => view(r, bySpec[r.spec_id]));
}

/** The newest report of every spec (what the garden view shows, also offline). Pass checksBySpec when it is at hand already. */
export function latestReports(teamId, bySpec = checksBySpec(teamId)) {
  const out = {};
  // one index lookup per spec (reports_spec), so older reports are never read
  const rows = sql(`SELECT r.* FROM (SELECT DISTINCT spec_id FROM reports WHERE team_id=?) s
    JOIN reports r ON r.rowid = (SELECT x.rowid FROM reports x WHERE x.team_id=? AND x.spec_id=s.spec_id ORDER BY x.created_at DESC, x.rowid DESC LIMIT 1)`).all(
    teamId,
    teamId,
  );
  for (const r of rows) out[r.spec_id] = view(r, bySpec[r.spec_id]);
  return out;
}

/** What is left to do, from the agent's point of view: released specs without a current "implemented" report, and decisions. */
export async function workList(team, agentKey = null, { pairing = true } = {}) {
  const t = team.id;
  if (team.row.agent_paused) {
    return {
      team: team.name,
      paused: true,
      work: [],
      note: 'A person has paused the agents of this team. Do not start new work; try again later. Answers to your questions and reports are still accepted.',
    };
  }
  const allChecks = checksBySpec(t);
  const latest = latestReports(t, allChecks);
  const rules = await releasedRules(team);
  const decisions = sql(
    "SELECT * FROM feedback WHERE team_id=? AND kind=? AND status IN ('open','answered','dismissed') ORDER BY created_at",
  ).all(t, DECISION);
  const feedbackOpen = Object.fromEntries(
    sql("SELECT spec_id, COUNT(*) AS n FROM feedback WHERE team_id=? AND status='open' AND kind<>? GROUP BY spec_id")
      .all(t, DECISION)
      .map((r) => [r.spec_id, r.n]),
  );
  const claims = activeClaims(t);
  const steer = steeringOf(t);
  const specs = store.approvedSpecs(t);
  const released = new Map(specs.map((s) => [s.id, s]));
  // a dependency is met when that spec is released and implemented in its current version
  const isBuilt = (id) => {
    const d = released.get(id);
    const r = latest[id];
    return !!d && !!r && r.status === 'implemented' && r.specVersion === d.version && r.review?.verdict !== 'returned';
  };
  const work = [];
  const others = [];
  const held = [];
  const waiting = [];
  let done = 0;
  for (const s of specs) {
    const rep = latest[s.id];
    const mine = decisions.filter((d) => d.spec_id === s.id);
    const open = mine.filter((d) => d.status === 'open');
    // answers and dismissals the agent has not reported on since: they unblock a blocked or unfinished spec, too
    const answered = mine.filter((d) => (d.status === 'answered' || d.status === 'dismissed') && (!rep || d.resolved_at > rep.createdAt));
    let state = null;
    if (!rep) state = 'new';
    else if (rep.specVersion < s.version) state = 'changed';
    else if (answered.length) state = 'decision_answered';
    else if (rep.status !== 'implemented') state = rep.status;
    else if (rep.review?.verdict === 'returned') state = 'sent_back';
    // outcome checks measure the effect once the spec is in use – that is for people to look at, not work for the agent
    const buildChecks = (allChecks[s.id] ?? []).filter((c) => !c.outcome);
    const chk = summarize(buildChecks);
    if (!state && (chk.failing || chk.stale || chk.unverified)) state = 'recheck';
    // the code was checked against older guardrails: new or reworded rules have to be checked against it
    const drift = rep && rep.status === 'implemented' && rep.specVersion === s.version ? rulesChanged(rules, rep.guardrails) : [];
    if (!state && drift.length) state = 'guardrails_changed';
    if (!state) {
      done += 1;
      if (!open.length) continue;
      state = 'implemented';
    }
    const options = (d) => {
      try {
        return JSON.parse(d.options) ?? [];
      } catch {
        return [];
      }
    };
    const st = steer[s.id];
    if (st?.hold) {
      held.push({ spec_id: s.id, title: s.title, state, ...(st.holdNote ? { note: st.holdNote } : {}) });
      continue;
    }
    const missing = (st?.depends ?? []).filter((d) => !isBuilt(d));
    if (missing.length) {
      waiting.push({ spec_id: s.id, title: s.title, state, waits_for: missing });
      continue;
    }
    const claim = claims[s.id];
    if (claim && claim.agent !== agentKey) {
      others.push({ spec_id: s.id, title: s.title, state, by: claim.by, until: claim.until, ...(claim.note ? { doing: claim.note } : {}) });
      continue;
    }
    work.push({
      ...(st && st.priority !== 'normal' ? { priority: st.priority } : {}),
      ...(st?.depends?.length ? { built_after: st.depends } : {}),
      ...(claim ? { claimed_by_you_until: claim.until } : {}),
      spec_id: s.id,
      title: s.title,
      type: s.specType,
      version: s.version,
      state,
      ...(state === 'changed'
        ? { changed_from: rep.specVersion, hint: `Call get_spec_changes("${s.id}") to see what changed since v${rep.specVersion}.` }
        : {}),
      ...(rep
        ? { last_report: { version: rep.specVersion, status: rep.status, at: rep.createdAt, summary: rep.summary.slice(0, 300) } }
        : {}),
      ...(open.length ? { waiting_for_decision: open.map((d) => ({ id: d.id, question: d.text, blocking: !!d.blocking })) } : {}),
      ...(answered.length
        ? {
            decisions_answered: answered.map((d) =>
              d.status === 'dismissed'
                ? {
                    id: d.id,
                    question: d.text,
                    outcome: 'dismissed',
                    answer: null,
                    note: d.reply || undefined,
                    dismissed_by: d.resolved_by,
                  }
                : {
                    id: d.id,
                    question: d.text,
                    outcome: 'answered',
                    answer: d.answer >= 0 ? (options(d)[d.answer]?.label ?? null) : null,
                    note: d.reply || undefined,
                    answered_by: d.resolved_by,
                  },
            ),
          }
        : {}),
      ...(feedbackOpen[s.id] ? { open_feedback: feedbackOpen[s.id] } : {}),
      ...(chk.total ? { checks: chk } : {}),
      ...(state === 'guardrails_changed'
        ? {
            rules_changed: drift.map((r) => ({ id: r.id, ...(r.kind ? { kind: r.kind } : {}), text: r.text, change: r.change })),
            hint: 'The guardrails changed since your last report. Check the code of this spec against these rules (get_team_context lists them, get_guardrails explains them). If it complies, report again (report_implementation, same status and criteria); if not, fix it – or ask with request_decision when a rule and the spec contradict each other.',
          }
        : {}),
      ...(state === 'sent_back'
        ? {
            review: {
              note: rep.review.note,
              ...(rep.review.criteria.length
                ? {
                    criteria: rep.review.criteria.map((id) => ({
                      id,
                      text: rep.criteria.find((c) => c.id === id)?.text ?? '',
                    })),
                  }
                : {}),
              by: rep.review.by,
              at: rep.review.at,
            },
            hint: 'A person reviewed your implementation and sent it back. Do what the note says (it is a request about the code, not a change of the spec – if it contradicts the spec, ask with request_decision), then report again with report_implementation: the new report goes to review again.',
          }
        : {}),
      ...(state === 'recheck'
        ? {
            hint: 'Run these checks again (list_checks shows how) and report each result with report_check_result. If one fails, fix the code or report the spec as partial. Checks marked needs_ci pass only when the CI pipeline reports them: make sure the pipeline runs them (GET /api/ci/checks lists what to run).',
            checks_to_run: buildChecks
              .filter((c) => c.state !== 'passing')
              .map((c) => ({
                name: c.name,
                kind: c.kind,
                how: c.how,
                expect: c.expect || undefined,
                state: c.state,
                ...(c.needsCi ? { needs_ci: true } : {}),
              })),
          }
        : {}),
    });
  }
  const rank = {
    decision_answered: 0,
    sent_back: 0.5,
    changed: 1,
    recheck: 2,
    guardrails_changed: 2.5,
    new: 3,
    in_progress: 4,
    partial: 5,
    blocked: 6,
    implemented: 7,
  };
  const prio = { high: 0, normal: 1, low: 2 };
  work.sort(
    (a, b) =>
      prio[a.priority ?? 'normal'] - prio[b.priority ?? 'normal'] || rank[a.state] - rank[b.state] || a.spec_id.localeCompare(b.spec_id),
  );
  // writing specs together: drafts a person asked for help with, and conversations that wait for an agent
  const refine = (pairing ? listRequests(t) : []).map((r) => {
    const spec = store.getItem(t, r.specId);
    const claim = claims[r.specId];
    return {
      request_id: r.id,
      spec_id: r.specId,
      title: spec?.title ?? '',
      kind: r.kind,
      task: r.task,
      ...(r.context ? { context: r.context } : {}),
      requested_by: r.requestedBy,
      at: r.createdAt,
      ...(spec ? { draft_rev: spec.rev, released_version: spec.version || null } : {}),
      ...(claim && claim.agent !== agentKey ? { claimed_by_other_agent: claim.by } : {}),
    };
  });
  const chats = (pairing ? listChats(t) : [])
    .filter((c) => c.waitingFor === 'agent')
    .map((c) => ({
      chat_id: c.id,
      spec_id: c.specId,
      topic: c.topic,
      kind: c.kind,
      started_by: c.startedBy,
      ...(c.last ? { last_message: { from: c.last.from, author: c.last.author, text: c.last.text.slice(0, 500), at: c.last.at } } : {}),
    }));
  return {
    team: team.name,
    ...(refine.length
      ? {
          refine,
          refine_note: `A person asked for help with these specs. Claim the spec (claim_spec), read it with get_spec draft=true, do what the task says and end with finish_request. ${
            editMode(team) === 'suggest'
              ? 'This team applies agent changes itself: update_draft_spec records your change as a suggestion per section – give a reason per section (section_why).'
              : 'This team lets agents write drafts directly: update_draft_spec changes the draft.'
          } Open questions go to the person in a conversation (start_chat) or as request_decision. kind review = do not change the draft, answer with add_feedback; kind outcome = the spec misses an outcome in use – the context has the measurements.`,
        }
      : {}),
    ...(chats.length
      ? {
          chats,
          chats_note:
            'People wait for you in these conversations. Read with read_chat (wait_seconds keeps you in the conversation), answer with send_chat_message, and stay until the person is done or closes it.',
        }
      : {}),
    released_specs: specs.length,
    up_to_date: done,
    work,
    ...(others.length ? { claimed_by_others: others } : {}),
    ...(held.length ? { on_hold: held } : {}),
    ...(waiting.length ? { waiting_on_specs: waiting } : {}),
    states:
      'new = never reported · sent_back = a person reviewed your "implemented" report and sent it back: read review.note, fix it and report again · changed = a newer version was released since your last report · recheck = implemented, but a check fails, is stale (too old or from an older version) or never ran – run it again · guardrails_changed = implemented, but guardrails were added or reworded since: check the code against rules_changed and report again · decision_answered = a person answered your question, or dismissed it (outcome "dismissed": do not ask it again – follow the note, or continue with your recommendation and say so in the report) · in_progress / partial / blocked = your last report · implemented = done, listed only because a question is still open · claimed_by_others = another agent is building these right now: leave them alone · on_hold = a person put these on hold: do not start or continue them · waiting_on_specs = these are built after the specs in waits_for are implemented · priority high / low = a person wants these sooner / later; the list is already in that order',
    note: work.length
      ? 'Claim an entry with claim_spec before you build it. Entries with a blocking waiting_for_decision must wait for a person; work on the others.'
      : others.length
        ? 'Nothing for you: the remaining specs are being built by other agents.'
        : 'Nothing to do: every released spec has an "implemented" report for its current version.',
  };
}

const sections = (md) => {
  const body = String(md).replace(/^---\n[\s\S]*?\n---\n/, '');
  const out = new Map();
  let name = '(intro)';
  let buf = [];
  for (const line of body.split('\n')) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) {
      out.set(name, buf.join('\n').trim());
      name = m[1];
      buf = [];
    } else buf.push(line);
  }
  out.set(name, buf.join('\n').trim());
  return out;
};

/** What changed between two released versions of a spec: the sections that differ and a unified diff. */
export async function specChanges(team, id, from, to) {
  const spec = store.getItem(team.id, id);
  if (!spec || spec.kind !== 'spec' || spec.version < 1) throw new ApiError(`No released spec "${id}".`, 404);
  const latest = sql('SELECT spec_version FROM reports WHERE team_id=? AND spec_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(
    team.id,
    id,
  );
  const b = to === undefined || to === null ? spec.version : Number(to);
  const a = from === undefined || from === null ? (latest && latest.spec_version < b ? latest.spec_version : b - 1) : Number(from);
  if (!Number.isInteger(b) || b < 1 || b > spec.version) throw new ApiError(`to must be a released version of ${id} (1–${spec.version}).`);
  if (!Number.isInteger(a) || a < 0 || a >= b) throw new ApiError(`from must be a version before v${b}.`);
  if (a === 0)
    return {
      id,
      from: null,
      to: b,
      note: `v${b} is the first version you see – read it completely with get_spec.`,
      sections_changed: [],
      diff: '',
    };
  let before, after, diff;
  try {
    [before, after, diff] = await Promise.all([
      store.readReleasedSpec(team, id, a),
      store.readReleasedSpec(team, id, b),
      store.diffReleasedSpec(team, id, a, b),
    ]);
  } catch {
    throw new ApiError(`The released files of ${id} v${a}/v${b} were not found in the repository.`, 404);
  }
  const A = sections(before),
    B = sections(after);
  const changed = [];
  for (const [k, v] of B)
    if (!A.has(k)) changed.push({ section: k, change: 'added' });
    else if (A.get(k) !== v) changed.push({ section: k, change: 'changed' });
  for (const k of A.keys()) if (!B.has(k)) changed.push({ section: k, change: 'removed' });
  const title = (md) => /^title:\s*(.*)$/m.exec(md)?.[1];
  return {
    id,
    from: a,
    to: b,
    ...(title(before) !== title(after) ? { title_changed: true } : {}),
    sections_changed: changed,
    diff: diff.length > 60000 ? `${diff.slice(0, 60000)}\n… (diff truncated – read the full spec with get_spec)` : diff,
  };
}
