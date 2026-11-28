import express from 'express';
import {
  ROLES,
  perms,
  requireUser,
  requireTeam,
  requireInstanceAdmin,
  loginWithPassword,
  startSession,
  endSession,
  setPassword,
  verifyPassword,
  createUser,
  updateUser,
  deleteUser,
  listUsers,
  getUser,
  createPat,
  listPats,
  revokePat,
  AuthError,
  MCP_SCOPES,
  meSummary,
  verifyPat,
  members,
  setMember,
  removeMember,
  teamsFor,
  userFromRequest,
  throttleUser,
  listSessions,
  revokeSession,
} from './auth.js';
import { audit, listAudit } from './audit.js';
import { Limiter, ipLimit } from './ratelimit.js';
import { db } from './db.js';
import { listConnections, revokeConnection } from './oauth.js';
import { PROJECT_NAME, PUBLIC_URL, OIDC, ALLOW_TEAM_CREATION, MAX_TEAMS_PER_USER } from './config.js';
import {
  createTeam,
  renameTeam,
  setFoundationAuto,
  setCiRequired,
  setAgentEditMode,
  setReadinessBlock,
  setAgentPaused,
  setFeedbackMail,
  setFeedbackKeepDays,
  deleteTeamRows,
  listTeams,
  teamsCreatedBy,
  publicGit,
  saveGitSettings,
  getTeam,
  TeamError,
} from './teams.js';
import { lookupDefinitions, LookupError } from './lookup.js';
import { testRemote, pushTeam, generateSshKey, forgetHostKey } from './gitremote.js';
import { mailEnabled, mailInfo, sendMail, mailError, invitationMail } from './mailer.js';
import {
  createInvite,
  listInvites,
  revokeInvite,
  inviteByToken,
  registerFromInvite,
  acceptForUser,
  declineForUser,
  invitesForEmail,
  markInviteMailed,
} from './invites.js';
import {
  listGlobalTerms,
  createGlobalTerm,
  updateGlobalTerm,
  deleteGlobalTerm,
  importGlobalTerms,
  GlossaryError,
} from './globalGlossary.js';
import {
  bumpGarden,
  addFeedback,
  listFeedback,
  setFeedback,
  getFeedback,
  PROPOSALS,
  openCounts,
  applyFeedbackOps,
  gardenFeedback,
  gardenRev,
} from './feedback.js';
import { listReports, latestReports, guardrailDrift } from './reports.js';
import { teamMetrics } from './metrics.js';
import { listAgents, activeClaims } from './agents.js';
import { steeringOf, setSteering } from './steering.js';
import { recordRun, listChecks, runHistory, checksBySpec, acknowledgeOutcome } from './checks.js';
import { reviewReport } from './review.js';
import * as pairing from './pairing.js';
import { publicHook, saveHook, testHook } from './hooks.js';
import { listTypes, createType, updateType, deleteType, TypeError_ } from './specTypes.js';
import * as store from './store.js';
import * as sharing from './sharing.js';
import { saveImage, findImage, ImageError } from './images.js';
import { IMAGE_MAX_BYTES } from '../shared/images.js';

// pending invitations by e-mail address only for accounts whose address is proven (others accept by the link they were sent)
const me = (u) => ({ ...meSummary(u), invites: u.emailVerified ? invitesForEmail(u.email) : [] });

// ---- input check of one change of a sync batch (the body is untrusted: types, sizes)
const isStr = (v, max) => v == null || (typeof v === 'string' && v.length <= max);
function changeProblem(ch) {
  if (!ch || typeof ch !== 'object' || Array.isArray(ch)) return 'Not a change.';
  if (typeof ch.id !== 'string' || !ch.id || ch.id.length > 120) return 'Invalid id.';
  if (!['spec', 'doc', 'folder'].includes(ch.kind)) return 'Invalid kind.';
  if (ch.baseRev !== undefined && !Number.isInteger(ch.baseRev)) return 'Invalid baseRev.';
  const f = ch.fields;
  if (f === undefined) return null;
  if (!f || typeof f !== 'object' || Array.isArray(f)) return 'Invalid fields.';
  if (!isStr(f.title, 300)) return 'The title is too long (300 characters at most).';
  if (!isStr(f.body, 2_000_000)) return 'The text is too long (2 000 000 characters at most).';
  if (!isStr(f.specType, 40)) return 'Invalid spec type.';
  if (f.pinned != null && typeof f.pinned !== 'boolean') return 'Invalid pinned flag.';
  if (f.links != null && (!Array.isArray(f.links) || f.links.length > 100 || f.links.some((l) => typeof l !== 'string' || l.length > 120)))
    return 'Invalid links.';
  if (!isStr(f.implements, 120)) return 'Invalid implements.';
  return null;
}

async function applyChange(ch, team, user, role) {
  const { id, kind, baseRev = 0, fields = {}, approve, revoke } = ch;
  const t = team.id;
  const rights = perms(role);
  try {
    if (!['spec', 'doc', 'folder'].includes(kind)) throw new store.ApiError('invalid kind');
    if (!rights.includes('write')) return { id, status: 'error', forbidden: true, message: `Your role (${role}) cannot edit.` };
    if ((approve || revoke) && !rights.includes('approve'))
      return {
        id,
        status: 'error',
        forbidden: true,
        message: `Your role (${role}) cannot ${approve ? 'approve' : 'revoke'}. Ask an approver.`,
      };
    const cur = store.getItem(t, id);
    if (cur && cur.kind !== kind) throw new store.ApiError(`${id} exists as a ${cur.kind}`);
    // Withdrawing a released foundation document (vision, a guardrail, a glossary term …) takes it away from every agent: like
    // revoking a spec it needs approval rights – unless the team lets edits of foundation documents go live by themselves anyway.
    const releasedFoundation = cur?.kind === 'doc' && cur.pinned && cur.status === 'approved' && !cur.core;
    const withdraws = releasedFoundation && (ch.delete || ('pinned' in fields && fields.pinned === false));
    if (withdraws && !rights.includes('approve') && !team.row.foundation_auto)
      return {
        id,
        status: 'error',
        forbidden: true,
        message: `${id} is released: your role (${role}) cannot withdraw it. Ask an approver.`,
        item: cur,
      };

    if (ch.delete) {
      if (!cur) return { id, status: 'applied', deleted: true };
      if (cur.rev !== baseRev) return { id, status: 'conflict', server: cur };
      if (cur.kind === 'spec' && cur.status === 'approved' && rights.includes('approve')) await store.revokeSpec(team, id, user); // approvers: revoke automatically (others still get the "revoke it first" error)
      if (cur.kind === 'doc' && cur.pinned && cur.status === 'approved' && !cur.core) await store.unreleaseDoc(team, id, user);
      store.deleteItem(t, id, baseRev);
      return { id, status: 'applied', deleted: true };
    }
    if (cur && cur.rev !== baseRev) {
      // A retry after a lost response: the server already holds exactly what this change says – it was applied.
      const same =
        !approve &&
        !revoke &&
        Object.keys(fields).length > 0 &&
        ['title', 'body', 'pinned', 'specType', 'implements'].every(
          (k) => !(k in fields) || (fields[k] || null) === (cur[k] || null) || fields[k] === cur[k],
        ) &&
        (!('links' in fields) || JSON.stringify(fields.links) === JSON.stringify(cur.links));
      return same ? { id, status: 'applied', item: cur } : { id, status: 'conflict', server: cur };
    }
    if (!cur && baseRev !== 0) return { id, status: 'conflict', server: null };

    const hasFields = ['title', 'body', 'links', 'pinned', 'specType', 'implements'].some((k) => k in fields);
    let item = cur;
    if (!cur || hasFields) {
      // a spec that implements another: the reference is checked (and given a version) here, so a bad one fails early
      const impl =
        kind === 'spec' && 'implements' in fields && (fields.implements || null) !== (cur?.implements ?? null)
          ? fields.implements
            ? sharing.normaliseImplements(team, fields.implements)
            : null
          : undefined;
      const f = {
        id,
        kind,
        title: fields.title,
        body: fields.body,
        links: fields.links,
        pinned: fields.pinned,
        specType: fields.specType,
        implements: impl,
      };
      if (f.links && !Array.isArray(f.links)) throw new store.ApiError('links must be an array');
      if (f.links) sharing.checkNewLinks(team, f.links, cur?.links); // a link to another team's item needs access to it
      item = store.saveItem(t, f, baseRev, user);
    }
    if (kind === 'spec' && approve) {
      pairing.assertReady(team, id); // only where the team blocks "Let it bloom" while the readiness check warns
      item = await store.releaseSpec(team, id, user);
    } else if (kind === 'spec' && revoke) item = await store.revokeSpec(team, id, user);
    else if (kind === 'doc' && approve) item = await store.releaseDoc(team, id, user);
    if (kind === 'doc' && item.pinned && !approve) {
      if (team.row.foundation_auto) store.scheduleFoundation(t, id, user); // goes live shortly after the last edit
    } else if (kind === 'doc' && !item.pinned && cur?.pinned && cur.status === 'approved') {
      item = await store.unreleaseDoc(team, id, user); // un-pinned: no longer always-on
    }
    return { id, status: 'applied', item };
  } catch (e) {
    // One failing change must not fail the whole batch (the others are already stored); report it per change, with the current item.
    const item = (() => {
      try {
        return store.getItem(t, id) ?? undefined;
      } catch {
        return undefined;
      }
    })();
    if (e instanceof store.ApiError) return { id, status: 'error', message: e.message, ...(item ? { item } : {}) };
    console.error('sync change failed:', id, e);
    return {
      id,
      status: 'error',
      message: 'The server could not publish this change. It will be retried with the next sync.',
      ...(item ? { item } : {}),
    };
  }
}
/** Carries out what an agent proposed and a person accepted: release the spec, or delete it (revoking it first when it is released). */
async function acceptProposal(team, fb, body, user) {
  const t = team.id;
  const spec = store.getItem(t, fb.specId);
  if (!spec || spec.kind !== 'spec') throw new store.ApiError(`${fb.specId} no longer exists.`, 404);
  const patch = { status: 'accepted', reply: body.reply };
  if (PROPOSALS[fb.kind] === 'release') {
    pairing.assertReady(team, spec.id);
    await store.releaseSpec(team, spec.id, user);
    return setFeedback(t, fb.id, patch, user, { execute: true });
  }
  if (spec.status === 'approved') await store.revokeSpec(team, spec.id, user);
  const out = setFeedback(t, fb.id, patch, user, { execute: true }); // read before the delete removes the spec's feedback
  store.deleteItem(t, spec.id, store.getItem(t, spec.id).rev);
  return out;
}
const order = (c) => (c.delete ? (c.kind === 'folder' ? 3 : 2) : c.kind === 'folder' ? -1 : c.kind === 'doc' ? 0 : 1); // folders/docs first, deletions last

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const teamView = (team, role) => ({
  id: team.id,
  key: team.key,
  name: team.name,
  role,
  foundationAuto: !!team.row.foundation_auto,
  ciRequired: !!team.row.ci_required,
  agentEditMode: team.row.agent_edit_mode ?? 'suggest',
  readinessBlock: !!team.row.readiness_block,
  agentPaused: !!team.row.agent_paused,
  feedbackMail: !!team.row.feedback_mail,
  feedbackKeepDays: team.row.feedback_keep_days,
  mailEnabled,
  git: publicGit(team),
  ...(role === 'admin' ? { hook: publicHook(team) } : {}),
});

// keeps one admin from using the invite form as a mail cannon
const inviteLimiter = new Limiter({ windowMs: 3600_000, max: 30 });
const imageLimiter = new Limiter({ windowMs: 3600_000, max: 300 });
function inviteBudget(teamId) {
  if (!inviteLimiter.hit(teamId)) throw new AuthError('Too many invitations in the last hour – try again later', 429);
}
const csrf = (req) => {
  if (req.get('x-specs') !== '1') throw new AuthError('missing x-specs header', 403);
};

export function apiRouter() {
  const r = express.Router();
  r.use(express.json({ limit: '5mb' }));

  // ---- public (limited per IP: these routes need no sign-in)
  r.use(['/auth', '/invites'], ipLimit({ windowMs: 60_000, max: 120 }));
  r.get('/auth/config', (_req, res) => res.json({ project: PROJECT_NAME, oidc: OIDC ? { name: OIDC.name } : null }));
  r.post(
    '/auth/login',
    wrap(async (req, res) => {
      csrf(req);
      let user;
      try {
        user = await loginWithPassword(req.body?.email, req.body?.password, req.ip);
      } catch (e) {
        if (e instanceof AuthError && e.status !== 429)
          audit(req, 'auth.login.failed', {
            target: String(req.body?.email ?? '')
              .slice(0, 254)
              .toLowerCase(),
            detail: { status: e.status },
          });
        throw e;
      }
      startSession(res, user, req.get('user-agent'));
      audit(req, 'auth.login', { actor: user });
      res.json({ me: me(user) });
    }),
  );
  r.post('/auth/logout', (req, res) => {
    if (req.get('x-specs') !== '1') return res.status(403).json({ error: 'missing x-specs header' }); // a foreign page must not be able to sign people out
    const u = userFromRequest(req);
    endSession(req, res);
    if (u) audit(req, 'auth.logout', { actor: u });
    res.json({ ok: true });
  });

  // invitation links work before sign-in
  r.get('/invites/:token', (req, res) => {
    const inv = inviteByToken(req.params.token);
    if (!inv) return res.status(404).json({ error: 'This invitation is invalid or has expired.' });
    res.json({
      invite: { teamName: inv.teamName, role: inv.role, email: inv.email, invitedBy: inv.invitedBy, userExists: inv.userExists },
    });
  });
  r.post(
    '/invites/:token/accept',
    wrap(async (req, res) => {
      csrf(req);
      const session = userFromRequest(req);
      if (session) {
        // existing account, signed in as the invited address
        const teamId = acceptForUser(session, { token: req.params.token });
        audit(req, 'invite.accept', { team: teamId, actor: session });
        return res.json({ me: me(getUser(session.id)), teamId });
      }
      const { user, teamId } = await registerFromInvite(req.params.token, { name: req.body?.name, password: req.body?.password });
      startSession(res, user, req.get('user-agent'));
      audit(req, 'invite.accept', { team: teamId, actor: user, detail: { newAccount: true } });
      res.json({ me: me(user), teamId });
    }),
  );

  // ---- a CI pipeline reports check results with a personal token (scope mcp:write, role editor+). Counts as source "ci".
  r.post(
    '/ci/checks/results',
    wrap(async (req, res) => {
      const m = /^Bearer (spc_\S+)$/.exec(req.get('authorization') ?? '');
      const p = m && verifyPat(m[1]);
      if (!p) return res.status(401).json({ error: 'Send a personal token: Authorization: Bearer spc_…' });
      if (!p.scopes.includes('mcp:write'))
        return res.status(403).json({ error: 'The token needs the scope "Read & write drafts" (mcp:write).' });
      const team = getTeam(p.teamId);
      const rows = Array.isArray(req.body?.results) ? req.body.results : [req.body];
      if (rows.length > 50) return res.status(400).json({ error: 'At most 50 results per call.' });
      const out = rows.map((x) => {
        try {
          const c = recordRun(
            team,
            {
              specId: x?.spec_id,
              name: x?.name,
              status: x?.status,
              value: x?.value,
              detail: x?.detail,
              ref: x?.ref,
              commit: x?.commit,
              specVersion: x?.spec_version,
            },
            { id: p.user.id, name: p.user.name, via: p.name },
            'ci',
          );
          return { spec_id: c.specId, name: c.name, state: c.state };
        } catch (e) {
          if (e instanceof store.ApiError) return { spec_id: x?.spec_id, name: x?.name, error: e.message };
          throw e;
        }
      });
      res.json({ results: out });
    }),
  );

  // ---- a pipeline asks which checks to run: every live check of the released specs, with how to run it and its current state.
  // Any personal token of the team (read scope is enough). ?state=failing,stale,unverified narrows it; ?spec= one spec.
  r.get(
    '/ci/checks',
    wrap(async (req, res) => {
      const m = /^Bearer (spc_\S+)$/.exec(req.get('authorization') ?? '');
      const p = m && verifyPat(m[1]);
      if (!p) return res.status(401).json({ error: 'Send a personal token: Authorization: Bearer spc_…' });
      const team = getTeam(p.teamId);
      const want = String(req.query.state ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
      const released = new Map(store.approvedSpecs(team.id).map((s) => [s.id, s]));
      const checks = listChecks(team.id, { specId: req.query.spec ? String(req.query.spec) : undefined })
        .filter((c) => released.has(c.specId) && (!want.length || want.includes(c.state)))
        .map((c) => ({
          spec_id: c.specId,
          spec_version: released.get(c.specId).version,
          name: c.name,
          kind: c.kind,
          how: c.how,
          expect: c.expect || undefined,
          criterion: c.criterion || undefined,
          state: c.state,
          ...(c.needsCi ? { needs_ci: true } : {}),
          last: c.last ?? undefined,
        }));
      res.json({ team: team.key, ci_required: !!team.row.ci_required, checks, report_to: `${PUBLIC_URL}/api/ci/checks/results` });
    }),
  );

  // ---- everything below needs a session
  r.use(requireUser);

  r.get('/me', (req, res) =>
    res.json({
      me: me(req.user),
      project: PROJECT_NAME,
      mcpUrl: `${PUBLIC_URL}/mcp`,
      roles: ROLES,
      canCreateTeam: ALLOW_TEAM_CREATION || req.user.admin,
    }),
  );
  r.post(
    '/me/password',
    wrap(async (req, res) => {
      throttleUser(req.user.id);
      const row = db.prepare('SELECT password_hash FROM users WHERE id=?').get(req.user.id);
      if (row.password_hash && !(await verifyPassword(String(req.body?.current ?? ''), row.password_hash))) {
        audit(req, 'user.password.failed');
        throw new AuthError('Current password is wrong', 403);
      }
      await setPassword(req.user.id, req.body?.password); // ends every session of this user …
      startSession(res, req.user, req.get('user-agent')); // … except this device, which gets a fresh one (agent tokens keep working)
      audit(req, 'user.password.change');
      res.json({ ok: true });
    }),
  );
  r.get('/me/sessions', (req, res) => res.json({ sessions: listSessions(req, req.user.id) }));
  r.delete('/me/sessions/:id', (req, res) => {
    const ok = revokeSession(req.user.id, req.params.id);
    if (ok) audit(req, 'user.session.revoke');
    res.json({ ok, sessions: listSessions(req, req.user.id) });
  });
  r.post('/me/invites/:id/accept', (req, res) => {
    const teamId = acceptForUser(req.user, { inviteId: req.params.id });
    res.json({ me: me(req.user), teamId });
  });
  r.post('/me/invites/:id/decline', (req, res) => res.json({ ok: declineForUser(req.user, req.params.id), me: me(req.user) }));

  // ---- personal MCP tokens + connected OAuth agents (each bound to one team)
  r.get('/me/tokens', (req, res) => res.json({ tokens: listPats(req.user.id), connections: listConnections(req.user.id) }));
  r.post(
    '/me/tokens',
    wrap(async (req, res) => {
      const out = createPat(req.user, { name: req.body?.name, scopes: req.body?.scopes, days: req.body?.days, teamId: req.body?.teamId });
      audit(req, 'token.create', {
        team: out.pat.teamId,
        target: out.pat.name,
        detail: { scopes: out.pat.scopes, expiresAt: out.pat.expiresAt },
      });
      res.json(out);
    }),
  );
  r.delete('/me/tokens/:id', (req, res) => {
    const ok = revokePat(req.user.id, req.params.id);
    if (ok) audit(req, 'token.revoke', { target: req.params.id });
    res.json({ ok });
  });
  r.delete('/me/connections/:id', (req, res) => {
    const ok = revokeConnection(req.user.id, req.params.id);
    if (ok) audit(req, 'oauth.connection.revoke', { target: req.params.id });
    res.json({ ok });
  });

  // ---- free definition lookup (Wikipedia / Wiktionary / dictionaryapi.dev), proxied so the browser never talks to third parties
  r.get(
    '/lookup',
    wrap(async (req, res) => res.json(await lookupDefinitions(req.query.q, req.query.lang, req.user.id))),
  );

  // ---- global glossary: everybody reads it (to import terms), instance admins maintain it
  r.get('/glossary/global', (_req, res) => res.json({ terms: listGlobalTerms() }));
  r.post(
    '/glossary/global',
    requireInstanceAdmin,
    wrap(async (req, res) => res.json({ term: createGlobalTerm(req.body, req.user), terms: listGlobalTerms() })),
  );
  r.post(
    '/glossary/global/import',
    requireInstanceAdmin,
    wrap(async (req, res) => res.json({ result: importGlobalTerms(req.body?.terms, req.body?.mode, req.user), terms: listGlobalTerms() })),
  );
  r.patch(
    '/glossary/global/:id',
    requireInstanceAdmin,
    wrap(async (req, res) => res.json({ term: updateGlobalTerm(req.params.id, req.body, req.user), terms: listGlobalTerms() })),
  );
  r.delete('/glossary/global/:id', requireInstanceAdmin, (req, res) =>
    res.json({ ok: deleteGlobalTerm(req.params.id), terms: listGlobalTerms() }),
  );

  // ---- teams: everybody can create their own team and invites others into it
  r.get('/teams', (req, res) => res.json({ teams: teamsFor(req.user).map(({ team, role }) => teamView(team, role)) }));
  r.post(
    '/teams',
    wrap(async (req, res) => {
      if (!ALLOW_TEAM_CREATION && !req.user.admin)
        throw new TeamError('Creating teams is restricted to administrators on this server', 403);
      if (!req.user.admin && teamsCreatedBy(req.user.id) >= MAX_TEAMS_PER_USER)
        throw new TeamError(`You can create up to ${MAX_TEAMS_PER_USER} teams`, 403);
      const team = createTeam({ name: req.body?.name, key: req.body?.key, createdBy: req.user.id });
      setMember(team.id, req.user.id, 'admin');
      store.ensureFoundation(team);
      audit(req, 'team.create', { team: team.id, target: team.key });
      res.json({ team: teamView(team, 'admin'), me: me(req.user) });
    }),
  );

  const team = express.Router({ mergeParams: true });
  r.use('/teams/:tid', team);

  // one round trip: push local changes, pull everything newer than `since`
  team.post(
    '/sync',
    requireTeam('read'),
    wrap(async (req, res) => {
      const { since = 0, changes = [], feedbackOps, gardenRev: have, fetchedSince, sharingRev: haveSharing } = req.body ?? {};
      if (!Array.isArray(changes)) return res.status(400).json({ error: 'changes must be an array' });
      if (changes.length > 2000) return res.status(413).json({ error: 'Too many changes in one sync (2000 at most)' });
      const results = [];
      const valid = [];
      for (const ch of changes) {
        const problem = changeProblem(ch);
        if (problem) results.push({ id: typeof ch?.id === 'string' ? ch.id.slice(0, 120) : undefined, status: 'error', message: problem });
        else valid.push(ch);
      }
      const leaving = valid.filter((c) => c.delete).map((c) => c.id);
      for (const ch of valid.sort((a, b) => order(a) - order(b))) {
        const out = await store.whileDeleting(leaving, () => applyChange(ch, req.team, req.user, req.role));
        results.push(out);
        if (out.status === 'applied' && (ch.approve || ch.revoke))
          audit(req, ch.approve ? `${ch.kind}.approve` : `${ch.kind}.revoke`, {
            team: req.team.id,
            target: ch.id,
            detail: { version: out.item?.version },
          });
        if (out.status === 'applied' && ch.delete) audit(req, `${ch.kind}.delete`, { team: req.team.id, target: ch.id });
      }
      // decisions and triage made offline travel with the sync
      const t = req.team.id;
      let fbResults = [];
      if (Array.isArray(feedbackOps) && feedbackOps.length) {
        if (!perms(req.role).includes('write'))
          fbResults = feedbackOps.map((op) => ({ id: op?.id, ok: false, error: `Your role (${req.role}) cannot answer or triage.` }));
        else {
          // accepting an agent's proposal (delete / release a spec) carries it out: approvers only, and it runs here, not in the plain triage path
          const rest = [];
          for (const op of feedbackOps.slice(0, 200)) {
            const fb = op?.status === 'accepted' && op?.answer == null ? getFeedback(t, String(op.id)) : null;
            if (!fb || !PROPOSALS[fb.kind] || fb.status === 'accepted') {
              rest.push(op);
              continue;
            }
            try {
              if (!perms(req.role).includes('approve'))
                throw new store.ApiError(`Your role (${req.role}) cannot accept this proposal: it needs approval rights. Ask an approver.`);
              await acceptProposal(req.team, fb, { reply: op.reply }, req.user);
              audit(req, `spec.${PROPOSALS[fb.kind]}`, { team: t, target: fb.specId, detail: { proposal: fb.id } });
              fbResults.push({ id: op.id, ok: true });
            } catch (e) {
              if (!(e instanceof store.ApiError)) throw e;
              fbResults.push({ id: op.id, ok: false, error: e.message });
            }
          }
          fbResults.push(...applyFeedbackOps(t, rest, req.user));
        }
      }
      const rev = gardenRev(t);
      const from = Number(since) || 0;
      // what the garden view needs offline; only sent when it changed
      const garden = async () => {
        const checks = checksBySpec(t);
        const reports = latestReports(t, checks);
        return {
          rev,
          feedback: gardenFeedback(t),
          reports,
          checks,
          agents: listAgents(t),
          claims: activeClaims(t),
          steering: steeringOf(t),
          pairing: pairing.pairingGarden(t),
          guardrailDrift: Object.fromEntries(
            Object.entries(await guardrailDrift(req.team, reports)).map(([k, v]) => [k, v.map((r) => r.id)]),
          ),
        };
      };
      const gardenData = have === rev ? null : await garden();
      // parent and child teams, inherited foundation, shares in both directions: only sent when something about sharing changed
      const sharingData =
        haveSharing === undefined || haveSharing === sharing.sharingRev()
          ? null
          : await sharing.sharingView(req.team, (id) => latestReports(id));
      res.json({
        results,
        fbResults,
        items: store.itemsSince(t, from),
        cursor: store.maxSeq(t),
        me: me(req.user),
        project: PROJECT_NAME,
        mcpUrl: `${PUBLIC_URL}/mcp`,
        specTypes: listTypes(t),
        feedbackOpen: openCounts(t),
        // Agent reads (fetched_at) travel apart from the items and from the garden: a read sends neither the item's body nor the whole
        // garden again. Clients that do not send fetchedSince (older clients) get none; a full sync (since 0) has them in the items already.
        ...(typeof fetchedSince === 'string'
          ? { fetched: from ? store.fetchedSince(t, fetchedSince) : {}, fetchedCursor: store.lastFetched(t) }
          : {}),
        ...(gardenData ? { garden: gardenData } : {}),
        ...(sharingData ? { sharing: sharingData } : {}),
      });
    }),
  );

  // images in specs and documents: editors upload (the raw bytes as the body), members read. Shared items of other teams show
  // their owner's images, so an image this team does not have is looked up in the teams that share with it.
  team.post('/images', requireTeam('write'), express.raw({ type: () => true, limit: IMAGE_MAX_BYTES }), (req, res) => {
    if (!imageLimiter.hit(req.user.id)) return res.status(429).json({ error: 'Too many uploads in the last hour – try again later' });
    try {
      res.status(201).json(saveImage(req.team.id, req.body, req.user.name ?? null));
    } catch (e) {
      if (e instanceof ImageError) return res.status(e.status).json({ error: e.message });
      throw e;
    }
  });
  team.get(
    '/images/:name',
    requireTeam('read'),
    wrap(async (req, res) => {
      const img = await findImage(req.team, String(req.params.name), store.repoFor, sharing.shareOwners(req.team));
      if (!img) return res.status(404).json({ error: 'unknown image' });
      res.set({
        'Content-Type': img.mime,
        'Cache-Control': 'private, max-age=31536000, immutable', // the name is the content hash
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Content-Disposition': 'inline',
      });
      res.end(img.data);
    }),
  );

  // feedback on specs: everyone reads, editors+ leave and triage it
  team.get('/feedback', requireTeam('read'), (req, res) =>
    res.json({ feedback: listFeedback(req.team.id, { specId: req.query.spec, status: req.query.status, kind: req.query.kind }) }),
  );
  team.post(
    '/feedback',
    requireTeam('write'),
    wrap(async (req, res) =>
      res.json({ feedback: addFeedback(req.team.id, req.body ?? {}, { id: req.user.id, name: req.user.name, via: null }) }),
    ),
  );
  team.patch(
    '/feedback/:id',
    requireTeam('write'),
    wrap(async (req, res) => {
      const fb = getFeedback(req.team.id, req.params.id);
      if (fb && PROPOSALS[fb.kind] && fb.status !== 'accepted' && req.body?.status === 'accepted') {
        // accepting a proposal carries it out
        if (!perms(req.role).includes('approve'))
          throw new store.ApiError(`Your role (${req.role}) cannot accept this: it needs approval rights. Ask an approver.`, 403);
        const out = await acceptProposal(req.team, fb, req.body, req.user);
        audit(req, `spec.${PROPOSALS[fb.kind]}`, { team: req.team.id, target: fb.specId, detail: { proposal: fb.id } });
        return res.json({ feedback: out });
      }
      res.json({ feedback: setFeedback(req.team.id, req.params.id, req.body ?? {}, req.user) });
    }),
  );

  // implementation reports: agents write them through MCP, everyone in the team reads them
  team.get('/reports', requireTeam('read'), (req, res) =>
    res.json({ reports: listReports(req.team.id, { specId: req.query.spec ? String(req.query.spec) : undefined }) }),
  );

  // released versions of one spec (Git tags), for the History tab
  team.get(
    '/versions',
    requireTeam('read'),
    wrap(async (req, res) => {
      const id = String(req.query.spec ?? '');
      if (!/^[\w.-]+(\/[\w.-]+)*$/.test(id)) return res.status(400).json({ error: 'spec is required' });
      res.json({ versions: await store.specVersions(req.team, id) });
    }),
  );

  // commits that touched one released document (History of a glossary term)
  team.get(
    '/doc-history',
    requireTeam('read'),
    wrap(async (req, res) => {
      const id = String(req.query.path ?? '');
      if (!store.DOC_ID.test(id)) return res.status(400).json({ error: 'path is required' });
      res.json({ history: await store.docHistory(req.team, id) });
    }),
  );

  // steering: approvers set priority, hold and dependencies of a spec (what the agents build next)
  team.patch(
    '/steering/:spec',
    requireTeam('approve'),
    wrap(async (req, res) => {
      const out = setSteering(req.team.id, req.params.spec, req.body ?? {}, req.user);
      audit(req, 'spec.steer', {
        team: req.team.id,
        target: req.params.spec,
        detail: { priority: out.priority, hold: out.hold, depends: out.depends },
      });
      res.json({ steering: out, all: steeringOf(req.team.id) });
    }),
  );
  // the second gate: approvers accept what an agent reported as implemented, or send it back with a note
  team.post(
    '/reviews/:spec',
    requireTeam('approve'),
    wrap(async (req, res) => {
      const b = req.body ?? {};
      const report = reviewReport(
        req.team,
        String(req.params.spec),
        { verdict: b.verdict, note: b.note, criteria: b.criteria, reportId: b.reportId },
        req.user,
      );
      audit(req, `spec.${report.review.verdict === 'accepted' ? 'accept_build' : 'send_back'}`, {
        team: req.team.id,
        target: report.specId,
        detail: { version: report.specVersion, report: report.id },
      });
      res.json({ report });
    }),
  );
  // ---- writing specs together with an agent (server/pairing.js). Editors and approvers ask, apply and talk; everyone reads.
  team.post(
    '/requests',
    requireTeam('write'),
    wrap(async (req, res) => {
      const b = req.body ?? {};
      const out = pairing.requestHelp(
        req.team,
        { specId: b.specId, kind: b.kind, task: b.task, context: b.context, feedbackId: b.feedbackId, checkName: b.checkName },
        req.user,
      );
      res.json({ request: out });
    }),
  );
  team.get('/requests', requireTeam('read'), (req, res) =>
    res.json({
      requests: pairing.listRequests(req.team.id, {
        status: req.query.status ? String(req.query.status) : 'open',
        specId: req.query.spec ? String(req.query.spec) : undefined,
      }),
    }),
  );
  team.post(
    '/requests/:id/withdraw',
    requireTeam('write'),
    wrap(async (req, res) => res.json({ request: pairing.withdrawRequest(req.team, req.params.id, req.user) })),
  );
  team.get('/suggestions', requireTeam('read'), (req, res) =>
    res.json({
      suggestions: pairing.listSuggestions(req.team.id, {
        specId: req.query.spec ? String(req.query.spec) : undefined,
        status: req.query.status ? String(req.query.status) : 'open',
      }),
    }),
  );
  team.post(
    '/suggestions/:id/apply',
    requireTeam('write'),
    wrap(async (req, res) => res.json(pairing.applySuggestion(req.team, req.params.id, req.body?.sections, req.user))),
  );
  team.post(
    '/suggestions/:id/discard',
    requireTeam('write'),
    wrap(async (req, res) => res.json(pairing.discardSuggestion(req.team, req.params.id, req.body?.sections, req.user))),
  );
  team.get('/readiness/:spec', requireTeam('read'), (req, res) =>
    res.json({ readiness: pairing.specReadiness(req.team, String(req.params.spec)) }),
  );
  team.get('/chats', requireTeam('read'), (req, res) =>
    res.json({
      chats: pairing.listChats(req.team.id, {
        status: req.query.status ? String(req.query.status) : 'open',
        specId: req.query.spec ? String(req.query.spec) : undefined,
      }),
    }),
  );
  team.post(
    '/chats',
    requireTeam('write'),
    wrap(async (req, res) => {
      const b = req.body ?? {};
      res.json({
        chat: pairing.startChat(
          req.team,
          { specId: b.specId, topic: b.topic, text: b.text, kind: b.kind },
          { kind: 'person', name: req.user.name },
        ),
      });
    }),
  );
  team.get('/chats/:id', requireTeam('read'), (req, res) =>
    res.json(pairing.readChat(req.team.id, req.params.id, Number(req.query.after) || 0)),
  );
  team.post(
    '/chats/:id/messages',
    requireTeam('write'),
    wrap(async (req, res) =>
      res.json({ message: pairing.postMessage(req.team, req.params.id, req.body?.text, { kind: 'person', name: req.user.name }) }),
    ),
  );
  team.post(
    '/chats/:id/close',
    requireTeam('write'),
    wrap(async (req, res) => res.json({ chat: pairing.closeChat(req.team, req.params.id, req.user) })),
  );
  // an outcome is off target and a person has seen it: the reminder on Today goes away until it fails anew
  team.post(
    '/outcomes/:spec/ack',
    requireTeam('write'),
    wrap(async (req, res) =>
      res.json({ check: acknowledgeOutcome(req.team, String(req.params.spec), String(req.body?.name ?? ''), req.user) }),
    ),
  );
  team.get('/metrics', requireTeam('read'), (req, res) => res.json({ metrics: teamMetrics(req.team) }));
  team.get('/checks', requireTeam('read'), (req, res) => {
    const specId = req.query.spec ? String(req.query.spec) : undefined;
    res.json({ checks: listChecks(req.team.id, { specId }).map((c) => ({ ...c, runs: runHistory(req.team.id, c.specId, c.name, 10) })) });
  });

  team.get('/', requireTeam(), (req, res) => res.json({ team: teamView(req.team, req.role) }));
  team.patch(
    '/',
    requireTeam('admin'),
    wrap(async (req, res) => {
      let t = req.team;
      if (req.body?.name !== undefined) t = renameTeam(t.id, req.body.name);
      if (req.body?.ciRequired !== undefined) {
        t = setCiRequired(t.id, !!req.body.ciRequired);
        bumpGarden(t.id);
      }
      if (req.body?.foundationAuto !== undefined) {
        t = setFoundationAuto(t.id, !!req.body.foundationAuto);
        if (t.row.foundation_auto) await store.startupSweep(); // catch up on documents edited while auto-release was off
      }
      if (req.body?.agentEditMode !== undefined) t = setAgentEditMode(t.id, req.body.agentEditMode);
      if (req.body?.readinessBlock !== undefined) t = setReadinessBlock(t.id, !!req.body.readinessBlock);
      if (req.body?.feedbackMail !== undefined) t = setFeedbackMail(t.id, !!req.body.feedbackMail);
      if (req.body?.feedbackKeepDays !== undefined) t = setFeedbackKeepDays(t.id, req.body.feedbackKeepDays);
      if (req.body?.agentPaused !== undefined) {
        const was = !!t.row.agent_paused;
        t = setAgentPaused(t.id, !!req.body.agentPaused);
        bumpGarden(t.id);
        if (was && !req.body.agentPaused) store.events.emit('resumed', { teamId: t.id });
      }
      if (req.body?.hook !== undefined) t = saveHook(t.id, req.body.hook ?? {});
      audit(req, 'team.update', {
        team: t.id,
        detail: {
          fields: Object.keys(req.body ?? {}).filter((k) =>
            [
              'name',
              'foundationAuto',
              'feedbackMail',
              'feedbackKeepDays',
              'hook',
              'ciRequired',
              'agentEditMode',
              'readinessBlock',
            ].includes(k),
          ),
          ...(req.body?.hook !== undefined
            ? {
                hookHost: (() => {
                  try {
                    return new URL(t.row.hook_url).host;
                  } catch {
                    return null;
                  }
                })(),
              }
            : {}),
        },
      });
      res.json({ team: teamView(t, req.role) });
    }),
  );
  team.post(
    '/hook/test',
    requireTeam('admin'),
    wrap(async (req, res) => {
      audit(req, 'team.hook.test', { team: req.team.id });
      res.json(await testHook(req.team.id));
    }),
  );
  team.post(
    '/leave',
    requireTeam(),
    wrap(async (req, res) => {
      if (req.user.admin && !members(req.team.id).some((m) => m.id === req.user.id))
        throw new AuthError('Instance admins are not members – nothing to leave');
      removeMember(req.team.id, req.user.id);
      audit(req, 'team.leave', { team: req.team.id });
      res.json({ me: me(req.user) });
    }),
  );
  team.delete(
    '/',
    requireInstanceAdmin,
    requireTeam(),
    wrap(async (req, res) => {
      if (String(req.body?.confirmKey ?? '').toUpperCase() !== req.team.key)
        throw new TeamError(`Type the team key (${req.team.key}) to confirm`);
      audit(req, 'team.delete', { team: req.team.id, target: req.team.key });
      await store.deleteTeamData(req.team);
      await forgetHostKey(req.team.id);
      sharing.beforeDeleteTeam(req.team.id); // child teams move up; shares of and to this team end
      deleteTeamRows(req.team.id);
      res.json({ ok: true, me: me(req.user) });
    }),
  );

  // ---- spec types (built-in + team-defined)
  // ---- sharing between teams (docs/SHARED-SPECS.md)
  const sharingOf = async (req) => sharing.sharingView(getTeam(req.team.id), (id) => latestReports(id));
  team.get(
    '/sharing',
    requireTeam('read'),
    wrap(async (req, res) => res.json({ sharing: await sharingOf(req) })),
  );
  // the parent team's admin asks a team to become its child; the child's admin accepts
  team.post(
    '/children',
    requireTeam('admin'),
    wrap(async (req, res) => {
      const child = sharing.requestLink(req.team, req.body?.key, req.user);
      audit(req, 'team.child.request', { team: req.team.id, target: child.key });
      res.json({ sharing: await sharingOf(req) });
    }),
  );
  /** ends a request, or the link to a child team */
  team.post(
    '/children/:cid/remove',
    requireTeam('admin'),
    wrap(async (req, res) => {
      const child = getTeam(req.params.cid);
      if (!child) throw new store.ApiError('No such team.', 404);
      sharing.cancelLink(req.team.id, child.id);
      if (child.row.parent_id === req.team.id) {
        sharing.unlink(child.id);
        audit(req, 'team.child.unlink', { team: req.team.id, target: child.key });
      }
      res.json({ sharing: await sharingOf(req) });
    }),
  );
  team.post(
    '/parent/:pid/accept',
    requireTeam('admin'),
    wrap(async (req, res) => {
      await sharing.acceptLink(req.team, req.params.pid, req.user);
      audit(req, 'team.parent.accept', { team: req.team.id, target: getTeam(req.params.pid)?.key });
      res.json({ sharing: await sharingOf(req) });
    }),
  );
  team.post(
    '/parent/:pid/decline',
    requireTeam('admin'),
    wrap(async (req, res) => {
      sharing.cancelLink(req.params.pid, req.team.id);
      res.json({ sharing: await sharingOf(req) });
    }),
  );
  team.post(
    '/parent/unlink',
    requireTeam('admin'),
    wrap(async (req, res) => {
      const parent = getTeam(req.team.row.parent_id ?? '');
      sharing.unlink(req.team.id);
      audit(req, 'team.parent.unlink', { team: req.team.id, target: parent?.key });
      res.json({ sharing: await sharingOf(req) });
    }),
  );
  // a newer foundation version of a parent team: what changed, and accepting it (it changes what agents build against)
  team.get('/foundation/:aid/diff', requireTeam('read'), (req, res) => {
    if (!sharing.ancestors(req.team.id).some((a) => a.id === req.params.aid))
      throw new store.ApiError('Not a parent team of this team.', 404);
    res.json({ changes: sharing.foundationDiff(req.params.aid, Number(req.query.from) || 0, Number(req.query.to) || 0) });
  });
  team.post(
    '/foundation/:aid/accept',
    requireTeam('approve'),
    wrap(async (req, res) => {
      const a = sharing.acceptFoundation(req.team, req.params.aid, req.body?.version, req.user);
      audit(req, 'foundation.accept', { team: req.team.id, target: a?.team.key, detail: { version: a?.pinned } });
      res.json({ sharing: await sharingOf(req) });
    }),
  );
  team.post(
    '/foundation/adopt',
    requireTeam('write'),
    wrap(async (req, res) => {
      const item = sharing.adoptInherited(req.team, req.body?.team, String(req.body?.file ?? ''), req.user);
      res.json({ item, sharing: await sharingOf(req) });
    }),
  );
  // shares this team makes (approvers) and answers to shares of other teams (approvers)
  team.post(
    '/shares',
    requireTeam('approve'),
    wrap(async (req, res) => {
      const { itemId, audience, teams } = req.body ?? {};
      const s = await sharing.share(req.team, String(itemId ?? ''), { audience, teams: Array.isArray(teams) ? teams : [] }, req.user);
      audit(req, 'share.update', {
        team: req.team.id,
        target: s.itemId,
        detail: { audience: s.audience, teams: s.teams.map((x) => x.key) },
      });
      res.json({ share: s, sharing: await sharingOf(req) });
    }),
  );
  team.post(
    '/shares/remove',
    requireTeam('approve'),
    wrap(async (req, res) => {
      sharing.unshare(req.team, String(req.body?.itemId ?? ''));
      audit(req, 'share.remove', { team: req.team.id, target: String(req.body?.itemId ?? '') });
      res.json({ sharing: await sharingOf(req) });
    }),
  );
  team.post(
    '/shared/answer',
    requireTeam('approve'),
    wrap(async (req, res) => {
      const owner = getTeam(String(req.body?.owner ?? ''));
      if (!owner) throw new store.ApiError('No such team.', 404);
      sharing.answerShare(req.team, owner, String(req.body?.itemId ?? ''), !!req.body?.accept, req.user);
      audit(req, req.body?.accept ? 'share.accept' : 'share.end', { team: req.team.id, target: `${owner.key}/${req.body?.itemId}` });
      res.json({ sharing: await sharingOf(req) });
    }),
  );
  /** one version of an item another team shared (?ref=@KEY/path@v3), with the list of its versions */
  team.get('/shared/item', requireTeam('read'), (req, res) => {
    const r = sharing.resolveRef(req.team, String(req.query.ref ?? ''), { version: Number(req.query.version) || undefined });
    const versions =
      sharing
        .sharedWith(req.team)
        .flatMap((s) => (s.owner.key === r.owner.key ? s.items : []))
        .find((i) => i.id === r.id)?.versions ?? [];
    res.json({ item: r, versions });
  });
  team.post(
    '/adopt',
    requireTeam('write'),
    wrap(async (req, res) => {
      const item = sharing.adopt(req.team, String(req.body?.ref ?? ''), { as: req.body?.as }, req.user);
      res.json({ item });
    }),
  );

  team.get('/spec-types', requireTeam('read'), (req, res) => res.json({ types: listTypes(req.team.id) }));
  team.post(
    '/spec-types',
    requireTeam('admin'),
    wrap(async (req, res) => {
      const type = createType(req.team.id, req.body);
      audit(req, 'spec-type.create', { team: req.team.id, target: type.key });
      res.json({ type, types: listTypes(req.team.id) });
    }),
  );
  team.patch(
    '/spec-types/:key',
    requireTeam('admin'),
    wrap(async (req, res) => res.json({ type: updateType(req.team.id, req.params.key, req.body), types: listTypes(req.team.id) })),
  );
  team.delete(
    '/spec-types/:key',
    requireTeam('admin'),
    wrap(async (req, res) => {
      deleteType(req.team.id, req.params.key);
      res.json({ types: listTypes(req.team.id) });
    }),
  );

  // ---- members + invitations
  team.get('/members', requireTeam('read'), (req, res) =>
    res.json({ members: members(req.team.id), roles: ROLES, invites: req.role === 'admin' ? listInvites(req.team.id) : [] }),
  );
  team.post(
    '/invites',
    requireTeam('admin'),
    wrap(async (req, res) => {
      inviteBudget(req.team.id);
      const out = createInvite({ team: req.team, email: req.body?.email, role: req.body?.role, by: req.user, vouched: req.user.admin });
      audit(req, 'invite.create', { team: req.team.id, target: out.invite.email, detail: { role: out.invite.role } });
      let emailed = false;
      let emailError = null;
      if (mailEnabled) {
        // the link is always returned too, so a failing mail server never blocks an invitation
        try {
          await sendMail({
            to: out.invite.email,
            ...invitationMail({
              teamName: req.team.name,
              inviterName: req.user.name,
              role: out.invite.role,
              link: out.link,
              expiresAt: out.invite.expiresAt,
              userExists: out.userExists,
            }),
          });
          emailed = true;
          markInviteMailed(out.invite.id); // the link reached the mailbox only: whoever uses it controls the address
        } catch (e) {
          emailError = `The e-mail could not be sent (${mailError(e)}). Send the link yourself.`;
          console.error('invite mail:', mailError(e));
        }
      }
      res.json({
        // A mailed link is not shown to the inviter: an account created from it proves the address. Without mail (or when it
        // failed) the inviter passes the link on, so an account created from it counts as unverified (see invites.js).
        ...(emailed ? {} : { link: out.link }),
        userExists: out.userExists,
        invite: out.invite,
        invites: listInvites(req.team.id),
        mailEnabled,
        emailed,
        emailError,
      });
    }),
  );
  team.delete('/invites/:id', requireTeam('admin'), (req, res) => {
    revokeInvite(req.team.id, req.params.id);
    audit(req, 'invite.revoke', { team: req.team.id, target: req.params.id });
    res.json({ invites: listInvites(req.team.id) });
  });
  team.patch(
    '/members/:uid',
    requireTeam('admin'),
    wrap(async (req, res) => {
      const cur = members(req.team.id).find((m) => m.id === req.params.uid);
      if (!cur) throw new AuthError('Not a member of this team', 404);
      if (cur.role === 'admin' && req.body?.role !== 'admin' && members(req.team.id).filter((m) => m.role === 'admin').length <= 1)
        throw new AuthError('A team needs at least one team admin (promote someone else first)');
      setMember(req.team.id, req.params.uid, req.body?.role);
      audit(req, 'member.role', { team: req.team.id, target: cur.email, detail: { from: cur.role, to: req.body?.role } });
      res.json({ members: members(req.team.id) });
    }),
  );
  team.delete(
    '/members/:uid',
    requireTeam('admin'),
    wrap(async (req, res) => {
      removeMember(req.team.id, req.params.uid);
      audit(req, 'member.remove', { team: req.team.id, target: req.params.uid });
      res.json({ members: members(req.team.id) });
    }),
  );

  // ---- Git connection of the team
  team.put(
    '/git',
    requireTeam('admin'),
    wrap(async (req, res) => {
      const before = req.team.row;
      const t = saveGitSettings(req.team.id, req.body ?? {}, { rootLocked: store.hasReleases(req.team.id) });
      audit(req, 'team.git.update', {
        team: req.team.id,
        detail: {
          url: t.row.git_url ? t.row.git_url.replace(/\/\/[^@/]*@/, '//') : null,
          branch: t.row.git_branch,
          root: t.row.git_root,
          auth: t.row.git_auth,
          secretChanged: before.git_secret !== t.row.git_secret,
        },
      });
      res.json({ git: publicGit(t) });
    }),
  );
  team.post(
    '/git/ssh-key',
    requireTeam('admin'),
    wrap(async (req, res) => {
      const publicKey = await generateSshKey(req.team.id);
      audit(req, 'team.git.sshkey', { team: req.team.id });
      res.json({ publicKey, git: publicGit(getTeam(req.team.id)) });
    }),
  );
  team.post(
    '/git/test',
    requireTeam('admin'),
    wrap(async (req, res) => {
      audit(req, 'team.git.test', { team: req.team.id });
      res.json(await testRemote(req.team.id));
    }),
  );
  // after the remote server really changed its SSH host key: forget the one learned earlier (the next connection learns the new one)
  team.post(
    '/git/forget-host-key',
    requireTeam('admin'),
    wrap(async (req, res) => {
      await forgetHostKey(req.team.id);
      audit(req, 'team.git.forgethostkey', { team: req.team.id });
      res.json({ ok: true });
    }),
  );
  team.post(
    '/git/push',
    requireTeam('approve'),
    wrap(async (req, res) => {
      audit(req, 'team.git.push', { team: req.team.id });
      const result = await pushTeam(req.team.id);
      res.json({ ...result, git: publicGit(getTeam(req.team.id)) });
    }),
  );

  // ---- instance administration: teams + accounts (people are invited by team admins, not created here)
  const admin = [requireInstanceAdmin];
  const withCounts = (u) => ({
    ...u,
    tokens: listPats(u.id).length,
    connections: listConnections(u.id).length,
    teams: teamsFor(u).map(({ team, role }) => ({ id: team.id, name: team.name, role })),
  });
  r.post(
    '/admin/mail/test',
    ...admin,
    wrap(async (req, res) => {
      if (!mailEnabled) throw new AuthError('No mail server configured (set SMTP_URL)', 400);
      try {
        await sendMail({
          to: req.user.email,
          subject: 'Specs: test e-mail',
          text: 'E-mail delivery from your Specs server works.\n',
          html: '<p>E-mail delivery from your Specs server works.</p>',
        });
      } catch (e) {
        throw new AuthError(`Sending failed: ${mailError(e)}`, 502);
      }
      res.json({ ok: true, to: req.user.email });
    }),
  );
  r.get('/admin/teams', ...admin, (_req, res) =>
    res.json({
      mail: mailInfo(),
      teams: listTeams().map((t) => ({
        id: t.id,
        key: t.key,
        name: t.name,
        createdAt: t.createdAt,
        members: members(t.id).length,
        items: store.count(t.id),
        gitUrl: t.row.git_url ?? '',
        parentId: t.row.parent_id ?? null,
        createdBy: t.row.created_by ? (getUser(t.row.created_by)?.email ?? null) : null,
      })),
    }),
  );
  // instance admins link teams directly (no request) and can move the global glossary into a team (usually the root of the tree)
  r.post(
    '/admin/teams/:tid/parent',
    ...admin,
    wrap(async (req, res) => {
      const child = getTeam(req.params.tid);
      if (!child) throw new store.ApiError('No such team.', 404);
      const parentId = req.body?.parentId ? String(req.body.parentId) : null;
      if (child.row.parent_id) sharing.unlink(child.id);
      if (parentId) await sharing.link(parentId, getTeam(child.id), req.user);
      audit(req, 'team.parent.set', { team: child.id, target: parentId ? getTeam(parentId)?.key : null });
      res.json({ ok: true });
    }),
  );
  r.post(
    '/admin/global-glossary/to-team',
    ...admin,
    wrap(async (req, res) => {
      const t = getTeam(String(req.body?.teamId ?? ''));
      if (!t) throw new store.ApiError('No such team.', 404);
      const n = sharing.globalGlossaryToTeam(t, listGlobalTerms(), req.user);
      if (n && t.row.foundation_auto)
        for (const d of store.allDocs(t.id).filter((x) => x.pinned && x.rev > x.releasedRev))
          store.scheduleFoundation(t.id, d.id, req.user);
      audit(req, 'glossary.global.to-team', { team: t.id, detail: { terms: n } });
      res.json({ terms: n });
    }),
  );
  r.get('/users', ...admin, (_req, res) => res.json({ users: listUsers().map(withCounts), roles: ROLES, scopes: MCP_SCOPES }));
  // programmatic account creation (automation, first setup); the UI uses invitations
  r.post(
    '/users',
    ...admin,
    wrap(async (req, res) => {
      const { email, name, admin: isAdmin, password, teamId, role } = req.body ?? {};
      const user = await createUser({ email, name, admin: !!isAdmin, password: password || undefined });
      if (teamId && getTeam(teamId)) setMember(teamId, user.id, role ?? 'viewer');
      audit(req, 'user.create', {
        target: user.email,
        detail: { admin: !!isAdmin, team: teamId ?? null, role: teamId ? (role ?? 'viewer') : null },
      });
      res.json({ user: withCounts(user) });
    }),
  );
  r.patch(
    '/users/:id',
    ...admin,
    wrap(async (req, res) => {
      const { admin: isAdmin, disabled, name, password } = req.body ?? {};
      audit(req, 'user.update', {
        target: req.params.id,
        detail: { admin: isAdmin, disabled, name: name !== undefined, passwordReset: password !== undefined },
      });
      res.json({ user: withCounts(await updateUser(req.params.id, { admin: isAdmin, disabled, name, password }, req.user)) });
    }),
  );
  r.delete(
    '/users/:id',
    ...admin,
    wrap(async (req, res) => {
      const gone = getUser(req.params.id);
      deleteUser(req.params.id, req.user);
      audit(req, 'user.delete', { target: gone?.email ?? req.params.id });
      res.json({ ok: true });
    }),
  );
  r.get('/users/:id/tokens', ...admin, (req, res) => {
    if (!getUser(req.params.id)) return res.status(404).json({ error: 'unknown user' });
    res.json({ tokens: listPats(req.params.id), connections: listConnections(req.params.id) });
  });
  r.delete('/users/:id/tokens/:tid', ...admin, (req, res) => {
    const ok = revokePat(req.params.id, req.params.tid);
    if (ok) audit(req, 'token.revoke', { target: req.params.tid, detail: { byAdmin: true, user: req.params.id } });
    res.json({ ok });
  });
  r.delete('/users/:id/connections/:cid', ...admin, (req, res) => {
    const ok = revokeConnection(req.params.id, req.params.cid);
    if (ok) audit(req, 'oauth.connection.revoke', { target: req.params.cid, detail: { byAdmin: true, user: req.params.id } });
    res.json({ ok });
  });
  r.get('/admin/audit', ...admin, (req, res) =>
    res.json({
      entries: listAudit({ limit: req.query.limit, before: req.query.before, action: req.query.action, teamId: req.query.team }),
    }),
  );

  r.use((err, _req, res, next) => {
    if (
      err instanceof AuthError ||
      err instanceof TeamError ||
      err instanceof store.ApiError ||
      err instanceof GlossaryError ||
      err instanceof LookupError ||
      err instanceof TypeError_
    )
      return res.status(err.status).json({ error: err.message });
    next(err);
  });
  return r;
}
