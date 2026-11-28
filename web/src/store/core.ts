// Client state: IndexedDB-backed items per team, an implicit outbox (pending items) and the sync engine.
import { idb } from './idb';
import type { Item, Me, SpecType, TeamInfo } from './types';
import { BUILTIN_TYPES, DEFAULT_TYPE, typeFrom } from '@shared/spectypes.js';
import { parse as parseBlocks, serialize as serializeBlocks } from '@shared/blocksModel.js';
import { IMAGE_REF, IMAGE_MAX_BYTES } from '@shared/images.js';
import {
  parseTermFile,
  formatTermFile,
  isTermPath,
  isProposedPath,
  isGlossaryPath,
  termPath,
  termFolder,
  slugify,
  folderSegment,
  rewriteRefsIn,
  refsIn,
  GLOSSARY_DIR,
} from '@shared/glossaryFiles.js';
import {
  parseRuleFile,
  formatRuleFile,
  rulePath,
  ruleFolder,
  ruleNumber,
  isRulePath,
  isProposedRulePath,
  isGuardrailsPath,
  GUARDRAILS_DIR,
} from '@shared/guardrailFiles.js';

export const state: any = {
  me: null as Me | null, // cached so the app opens offline
  teamId: null as string | null, // active team
  maps: new Map<string, Map<string, Item>>(), // team id -> Map(item id -> item)
  cursors: {} as Record<string, number>,
  fetched: {} as Record<string, string>, // per team: the newest agent read (fetched_at) this device knows; reads travel apart from the items
  authConfig: null as any,
  project: 'specs',
  feedback: {} as Record<string, Record<string, number>>, // open feedback per team and spec (from the last sync)
  sharing: {} as Record<string, any>, // per team: parent and child teams, inherited foundation, shares in both directions (server/sharing.js sharingView)
  garden: {} as Record<string, Garden>, // per team: open feedback + decisions and the newest implementation report of every spec (kept for offline use)
  fbOps: {} as Record<string, FbOp[]>, // per team: answers and triage done on this device that the server has not seen yet
  gardenNotice: null as string | null, // an answer the server refused
  mcpUrl: `${location.origin}/mcp`,
  online: navigator.onLine,
  syncing: false,
  sessionExpired: false,
  lastSync: null,
  error: null,
};
export type FbPatch = { status?: string; answer?: number; reply?: string };
export type FbOp = FbPatch & { id: string; n: number };
export type Garden = {
  rev: number;
  feedback: any[];
  reports: Record<string, any>;
  checks?: Record<string, any[]>;
  agents?: any[];
  claims?: Record<string, any>;
  steering?: Record<string, Steering>;
  guardrailDrift?: Record<string, string[]>;
  pairing?: { requests: any[]; suggestions: any[]; chats: any[] };
};
export type Steering = { priority: 'high' | 'normal' | 'low'; hold: boolean; holdNote?: string; depends: string[] };
const mapOf = (tid: string): Map<string, Item> => {
  if (!state.maps.has(tid)) state.maps.set(tid, new Map());
  return state.maps.get(tid);
};
Object.defineProperty(state, 'items', { get: (): Map<string, Item> => mapOf(state.teamId) });

/** Never-synced items the user removed locally. A push that was already in flight may still create them on the
 *  server; when that result arrives they come back marked for deletion instead of lingering as orphans. */
const dropped = new Set<string>();
const listeners = new Set<() => void>();
export const subscribe = (fn: () => void) => (listeners.add(fn), () => listeners.delete(fn));
export let version = 0;
export const getVersion = () => version;
export const emit = () => {
  version++;
  listeners.forEach((fn) => fn());
};

const meta = (key: string, value: unknown) => idb.put('meta', value, key);
const persist = (item: Item) => idb.put('items', { ...JSON.parse(JSON.stringify(item)), key: `${item.team}|${item.id}` });
const forget = (item: Item) => idb.del('items', `${item.team}|${item.id}`);

export async function init() {
  for (const rec of await idb.all('items')) mapOf(rec.team).set(rec.id, rec);
  state.cursors = (await idb.get('meta', 'cursors')) ?? {};
  state.fetched = (await idb.get('meta', 'fetched')) ?? {};
  state.me = (await idb.get('meta', 'me')) ?? null;
  state.authConfig = (await idb.get('meta', 'authConfig')) ?? null;
  state.project = state.authConfig?.project ?? 'specs';
  state.lastSync = (await idb.get('meta', 'lastSync')) ?? null;
  state.globalTerms = (await idb.get('meta', 'globalTerms')) ?? [];
  state.types = (await idb.get('meta', 'types')) ?? {};
  state.feedback = {};
  state.garden = (await idb.get('meta', 'garden')) ?? {};
  state.sharing = (await idb.get('meta', 'sharing')) ?? {};
  state.fbOps = (await idb.get('meta', 'fbOps')) ?? {};
  pickTeam((await idb.get('meta', 'teamId')) ?? null);
  // Single sign-on ends in a redirect to the app with only a session cookie set: pick that session up (password login does this itself).
  const ssoFlag = /(?:^|;\s*)specs_sso=1/.test(document.cookie);
  if (ssoFlag) document.cookie = 'specs_sso=; Max-Age=0; path=/';
  if (ssoFlag && navigator.onLine) {
    try {
      const res = await fetch('/api/me', { credentials: 'same-origin', headers: { 'x-specs': '1' } });
      if (res.ok) await adoptLogin((await res.json()).me);
    } catch {
      /* offline or no session: the login page stays */
    }
  }
  addEventListener('online', () => ((state.online = true), emit(), sync()));
  addEventListener('offline', () => ((state.online = false), emit()));
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && sync());
  setInterval(() => sync(), 30000);
  loadAuthConfig();
  sync();
}

function pickTeam(preferred: string | null | undefined) {
  const teams = state.me?.teams ?? [];
  state.teamId =
    teams.find((t: TeamInfo) => t.id === preferred)?.id ?? teams.find((t: TeamInfo) => t.id === state.teamId)?.id ?? teams[0]?.id ?? null;
  meta('teamId', state.teamId);
}
export const team = () => state.me?.teams.find((t: TeamInfo) => t.id === state.teamId) ?? null;
export const can = (perm: string) => !!team()?.perms.includes(perm);
export const isInstanceAdmin = () => !!state.me?.admin;
export function switchTeam(id: string) {
  pickTeam(id);
  emit();
}
/** pending work of the other teams (shown next to the switcher) */
export const otherTeams = () =>
  (state.me?.teams ?? ([] as TeamInfo[]))
    .filter((t: TeamInfo) => t.id !== state.teamId)
    .map((t: TeamInfo) => ({
      ...t,
      pending: [...mapOf(t.id).values()].filter(isPending).length,
      conflicts: [...mapOf(t.id).values()].filter((i) => i.conflict).length,
    }));

// ------------------------------------------------------------ api + auth
export async function api(method: string, url: string, body?: unknown): Promise<any> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: { 'x-specs': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && !url.startsWith('/api/auth/')) {
    state.sessionExpired = true;
    emit();
  }
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (!res.ok) throw Object.assign(new Error(data?.error ?? `Server error ${res.status}`), { status: res.status });
  return data;
}
export const teamApi = (method: string, path: string, body?: unknown) => api(method, `/api/teams/${state.teamId}${path}`, body);

/** Where the browser loads an image a spec or document shows: uploaded images (images/<name>) come from the team, other URLs stay. */
export const imageUrl = (src: string) => {
  const m = IMAGE_REF.exec(src);
  return m ? `/api/teams/${state.teamId}/images/${m[1]}` : src;
};
/** Uploads an image into the current team; returns the path the Markdown keeps (images/<name>). Needs a connection. */
export async function uploadImage(file: Blob): Promise<string> {
  if (file.size > IMAGE_MAX_BYTES) throw new Error(`The image is larger than ${IMAGE_MAX_BYTES / 1024 / 1024} MB`);
  if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new Error('Adding an image needs a connection');
  const res = await fetch(`/api/teams/${state.teamId}/images`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'x-specs': '1', 'content-type': file.type || 'application/octet-stream' },
    body: file,
  });
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (!res.ok) throw new Error(data?.error ?? `Server error ${res.status}`);
  return data.src;
}

export async function loadAuthConfig() {
  try {
    state.authConfig = await api('GET', '/api/auth/config');
    state.project = state.authConfig.project;
    await meta('authConfig', state.authConfig);
    emit();
  } catch {
    /* offline: use cached */
  }
}

async function wipeLocal() {
  state.maps.clear();
  state.cursors = {};
  state.fetched = {};
  state.types = {};
  state.feedback = {};
  state.garden = {};
  state.sharing = {};
  state.fbOps = {};
  state.gardenNotice = null;
  await idb.clear('items');
  await Promise.all([
    meta('cursors', {}),
    meta('fetched', {}),
    meta('lastSync', null),
    meta('teamId', null),
    meta('types', {}),
    meta('garden', {}),
    meta('sharing', {}),
    meta('fbOps', {}),
  ]);
}

export async function login(email: string, password: string) {
  const { me } = await api('POST', '/api/auth/login', { email, password });
  return adoptLogin(me);
}
export async function adoptLogin(me: Me) {
  if (state.me && state.me.id !== me.id) await wipeLocal(); // never mix two users' data on one device
  state.me = me;
  state.sessionExpired = false;
  state.error = null;
  await meta('me', me);
  pickTeam(state.teamId);
  emit();
  sync();
}

export async function logout() {
  try {
    await api('POST', '/api/auth/logout');
  } catch {
    /* offline: cookie stays but local state is wiped */
  }
  await wipeLocal();
  state.me = null;
  state.teamId = null;
  state.sessionExpired = false;
  await meta('me', null);
  emit();
}

/** Refresh /api/me (team list, roles) – e.g. after an admin changed something. */
export async function refreshMe(teamId?: string | null) {
  const { me } = await api('GET', '/api/me');
  await adoptMe(me, teamId);
}

// ------------------------------------------------------------ queries
const visible = (i: Item) => !i.del;
export const all = (kind: string): Item[] => [...state.items.values()].filter((i) => i.kind === kind && visible(i));
export const get = (id: string): Item | undefined => {
  const i = state.items.get(id);
  return i && visible(i) ? i : undefined;
};
export const isPending = (i: Item) => !!(i.dirty || i.approve || i.revoke || i.del);
export const hasUnreleased = (i: Item) => i.dirty || i.rev > i.releasedRev;

export function queue() {
  return [...state.items.values()]
    .filter((i) => isPending(i) && !i.conflict)
    .map((i) => {
      const noun = ({ spec: 'spec', doc: 'document', folder: 'folder' } as Record<string, string>)[i.kind];
      const base = i.baseRev === 0 ? `${i.kind === 'doc' ? 'Added' : 'Created'} ${noun}` : i.dirty ? `Edited ${noun}` : '';
      const what = i.del
        ? `Delete ${noun}`
        : i.revoke
          ? 'Revoke release'
          : i.approve
            ? base
              ? `${base} + approve`
              : 'Approve for release'
            : base;
      return { id: i.id, what, at: i.editedAt, error: i.syncError };
    })
    .sort((a: any, b: any) => (b.at ?? 0) - (a.at ?? 0));
}
export const conflicts = () => [...state.items.values()].filter((i) => i.conflict);
export const usedBy = (docId: string) => all('spec').filter((s) => s.links.includes(docId));

// ------------------------------------------------------------ spec types
export const specTypes = (): SpecType[] => state.types[state.teamId] ?? BUILTIN_TYPES.map((t: SpecType) => ({ ...t, builtin: true }));
export const specType = (key: string): SpecType => typeFrom(specTypes(), key);
export async function refreshTypes() {
  const { types } = await teamApi('GET', '/spec-types');
  state.types[state.teamId] = types;
  await meta('types', state.types);
  emit();
  return types;
}

/** Term definitions across the team's working copies (specs + documents). */
export const folderOf = (id: string) => (id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : '');
export const baseName = (id: string) => id.slice(id.lastIndexOf('/') + 1);

// ------------------------------------------------------------ mutations
const blank = (id: string, kind: Item['kind'], extra: Partial<Item> = {}): Item => ({
  id,
  team: state.teamId,
  kind,
  title: '',
  body: '',
  links: [],
  pinned: false,
  core: false,
  specType: DEFAULT_TYPE,
  rev: 0,
  status: 'draft',
  version: 0,
  releasedRev: 0,
  releasedAt: null,
  fetchedAt: null,
  createdAt: null,
  updatedAt: null,
  dirty: true,
  baseRev: 0,
  approve: false,
  revoke: false,
  del: false,
  conflict: null,
  localSeq: 1,
  editedAt: Date.now(),
  ...extra,
});

const SPEC_TEMPLATE = '## GOAL\n\n## REQUIREMENTS\n\n## ACCEPTANCE CRITERIA\n';

export function createSpec(typeKey: string = DEFAULT_TYPE) {
  const key = team()!.key;
  const n =
    Math.max(
      0,
      ...([...state.items.values()] as Item[])
        .filter((s) => s.kind === 'spec' && s.team === state.teamId && s.id.startsWith(`${key}-`))
        .map((s) => Number(/(\d+)$/.exec(s.id)?.[1] ?? 0)),
    ) + 1;
  const type = specType(typeKey);
  const item = blank(`${key}-${String(n).padStart(3, '0')}`, 'spec', {
    body: type.template || SPEC_TEMPLATE,
    specType: type.missing ? DEFAULT_TYPE : type.key,
  });
  dropped.delete(item.id);
  state.items.set(item.id, item);
  persist(item);
  emit();
  return item;
}

export const DOC_PATH =
  /^(?!.*\.\.)(?=.{3,120}$)[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*){0,7}\.(?:md|yaml|yml|json|txt)$/;
function checkDocPath(path: string) {
  path = path.trim().replace(/^\/+/, '');
  if (!DOC_PATH.test(path)) throw new Error('Use a path like adr/ADR-008.md (folders allowed; md, yaml, yml, json or txt)');
  if (state.items.get(path) && visible(state.items.get(path)!)) throw new Error(`${path} already exists`);
  return path;
}

export function createDoc(path: string, body?: string) {
  path = checkDocPath(path);
  dropped.delete(path);
  const item = blank(path, 'doc', {
    title: path,
    body: body ?? (path.endsWith('.md') ? `# ${baseName(path).replace(/\.md$/, '')}\n\n` : ''),
  });
  state.items.set(path, item);
  persist(item);
  emit();
  return item;
}

let syncTimer: ReturnType<typeof setTimeout>;
export function edit(id: string, patch: Partial<Item>) {
  const it = state.items.get(id);
  if (!it) return;
  Object.assign(it, patch, { dirty: true, localSeq: it.localSeq + 1, editedAt: Date.now(), syncError: null });
  persist(it);
  clearTimeout(syncTimer);
  syncTimer = setTimeout(sync, 2000);
  emit();
}

function flag(id: string, patch: Partial<Item>) {
  const it = state.items.get(id)!;
  Object.assign(it, patch, { editedAt: Date.now(), syncError: null });
  persist(it);
  emit();
  sync();
}
export const requestApprove = (id: string) => flag(id, { approve: true, revoke: false });
export const cancelApprove = (id: string) => flag(id, { approve: false });
export const requestRevoke = (id: string) => flag(id, { revoke: true, approve: false });
export const cancelRevoke = (id: string) => flag(id, { revoke: false });

export function toggleLink(specId: string, docId: string) {
  const s = state.items.get(specId)!;
  edit(specId, { links: s.links.includes(docId) ? s.links.filter((l: string) => l !== docId) : [...s.links, docId] });
}

/** Delete a spec or document. Never-synced items vanish immediately, others are queued. */
export function deleteItem(id: string) {
  const it = state.items.get(id);
  if (!it) return;
  if (it.kind === 'doc')
    for (const s of all('spec').filter((x: Item) => x.links.includes(id))) edit(s.id, { links: s.links.filter((l) => l !== id) });
  if (it.baseRev === 0) {
    state.items.delete(id);
    forget(it);
    dropped.add(id);
    emit();
    return;
  }
  Object.assign(it, { del: true, dirty: false, approve: false, revoke: false, editedAt: Date.now(), syncError: null });
  persist(it);
  emit();
  sync();
}

/** Move/rename a document: new path + relink specs + delete the old path (processed in this order by the server). */
export function moveDoc(oldId: string, newPath: string) {
  const old = state.items.get(oldId)!;
  const path = checkDocPath(newPath);
  if (path === oldId) return old;
  dropped.delete(path);
  const item = blank(path, 'doc', { title: path, body: old.body });
  state.items.set(path, item);
  persist(item);
  for (const s of all('spec').filter((x: Item) => x.links.includes(oldId)))
    edit(s.id, { links: s.links.map((l) => (l === oldId ? path : l)) });
  if (old.baseRev === 0) {
    state.items.delete(oldId);
    forget(old);
    dropped.add(oldId);
  } else {
    Object.assign(old, { del: true, dirty: false, editedAt: Date.now(), syncError: null });
    persist(old);
  }
  emit();
  sync();
  return item;
}

// ------------------------------------------------------------ folders, foundation documents
/** All folder paths of the team: explicit folder items plus every parent implied by a document path. */
export function folderPaths() {
  const set = new Set(all('folder').map((f) => f.id));
  for (const d of all('doc')) {
    const parts = d.id.split('/').slice(0, -1);
    parts.forEach((_, i) => set.add(parts.slice(0, i + 1).join('/')));
  }
  for (const f of [...set]) {
    const parts = f.split('/');
    parts.forEach((_, i) => set.add(parts.slice(0, i + 1).join('/')));
  }
  return [...set].sort();
}
export const folderEmpty = (path: string) => ![...all('doc'), ...all('folder')].some((x: Item) => x.id.startsWith(`${path}/`));
const FOLDER_PATH = /^(?!.*\.\.)(?=.{1,100}$)[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*){0,7}$/;

export function createFolder(path: string) {
  path = path.trim().replace(/^\/+|\/+$/g, '');
  if (!FOLDER_PATH.test(path)) throw new Error('Use letters, digits, . _ - and / (up to 8 levels), e.g. adr/2026');
  if (folderPaths().includes(path)) throw new Error(`${path} already exists`);
  if (state.items.get(path) && visible(state.items.get(path)!)) throw new Error(`${path} already exists`);
  dropped.delete(path);
  const item = blank(path, 'folder');
  state.items.set(path, item);
  persist(item);
  emit();
  sync();
  return item;
}

function dropItem(it?: Item) {
  if (!it) return;
  if (it.baseRev === 0) {
    state.items.delete(it.id);
    forget(it);
    dropped.add(it.id);
  } else {
    Object.assign(it, { del: true, dirty: false, approve: false, revoke: false, editedAt: Date.now(), syncError: null });
    persist(it);
  }
}
export function deleteFolder(path: string) {
  if (!folderEmpty(path)) throw new Error('Move or delete the documents in this folder first');
  dropItem(state.items.get(path));
  emit();
  sync();
}
/** Rename/move a folder together with everything inside it (documents are moved one by one, links follow). */
export function moveFolder(oldPath: string, newPath: string) {
  newPath = newPath.trim().replace(/^\/+|\/+$/g, '');
  if (!FOLDER_PATH.test(newPath)) throw new Error('Use letters, digits, . _ - and / (up to 8 levels)');
  if (newPath === oldPath) return;
  if (newPath.startsWith(`${oldPath}/`)) throw new Error('A folder cannot be moved into itself');
  if (folderPaths().includes(newPath)) throw new Error(`${newPath} already exists`);
  const re = (id: string) => newPath + id.slice(oldPath.length);
  for (const f of folderPaths().filter((p) => p === oldPath || p.startsWith(`${oldPath}/`))) {
    const target = re(f);
    if (!state.items.get(target)) {
      dropped.delete(target);
      const it = blank(target, 'folder');
      state.items.set(target, it);
      persist(it);
    }
  }
  for (const d of all('doc').filter((x: Item) => x.id.startsWith(`${oldPath}/`))) moveDoc(d.id, re(d.id));
  for (const f of all('folder')
    .filter((x: Item) => x.id === oldPath || x.id.startsWith(`${oldPath}/`))
    .sort((a: any, b: any) => b.id.length - a.id.length))
    dropItem(f);
  emit();
  sync();
}

/** Foundation documents are always available to agents (vision, strategy, glossary, anything pinned). */
export const foundationDocs = () => {
  const order = ['vision.md', 'strategy.md'];
  return all('doc')
    .filter((d) => d.pinned && !isGlossaryPath(d.id) && !isGuardrailsPath(d.id))
    .sort(
      (a: any, b: any) =>
        (order.indexOf(a.id) < 0 ? 9 : order.indexOf(a.id)) - (order.indexOf(b.id) < 0 ? 9 : order.indexOf(b.id)) ||
        a.id.localeCompare(b.id),
    );
};
export const setPinned = (id: string, on: boolean) => edit(id, { pinned: !!on });

// ------------------------------------------------------------ teams + invitations
async function adoptMe(me: Me, teamId?: string | null) {
  state.me = me;
  await meta('me', me);
  pickTeam(teamId ?? state.teamId);
  emit();
  sync();
}
export async function createTeam(name: string) {
  const res = await api('POST', '/api/teams', { name });
  await adoptMe(res.me, res.team.id);
  return res.team;
}
export async function acceptInvite(id: string) {
  const r = await api('POST', `/api/me/invites/${id}/accept`);
  await adoptMe(r.me, r.teamId);
}
export async function declineInvite(id: string) {
  const r = await api('POST', `/api/me/invites/${id}/decline`);
  await adoptMe(r.me);
}
export async function leaveTeam() {
  const r = await teamApi('POST', '/leave');
  state.maps.delete(state.teamId);
  await adoptMe(r.me, null);
}

export function resolveConflict(id: string, choice: 'server' | 'mine') {
  const it = state.items.get(id)!;
  const srv = it.conflict;
  if (!srv) return;
  if (choice === 'server') {
    if (srv.deleted) {
      state.items.delete(id);
      forget(it);
    } else {
      const next = fromServer(srv, it.team);
      state.items.set(id, next);
      persist(next);
    }
  } else {
    Object.assign(it, { baseRev: srv.rev, conflict: null, dirty: true, localSeq: it.localSeq + 1 }, serverMeta(srv));
    persist(it);
  }
  emit();
  sync();
}

// ------------------------------------------------------------ sync engine
const serverMeta = (s: any) => ({
  core: !!s.core,
  rev: s.rev,
  status: s.status,
  version: s.version,
  releasedRev: s.releasedRev,
  releasedAt: s.releasedAt,
  releasedBy: s.releasedBy,
  updatedBy: s.updatedBy,
  updatedVia: s.updatedVia ?? null,
  fetchedAt: s.fetchedAt,
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
});
const fromServer = (s: any, tid: string): Item => ({
  id: s.id,
  team: tid,
  kind: s.kind,
  title: s.title,
  body: s.body,
  links: s.links,
  pinned: !!s.pinned,
  specType: s.specType ?? DEFAULT_TYPE,
  implements: s.implements ?? null,
  origin: s.origin ?? null,
  ...serverMeta(s),
  dirty: false,
  baseRev: s.rev,
  approve: false,
  revoke: false,
  del: false,
  conflict: null,
  localSeq: 1,
  editedAt: null,
});

let again = false;
export async function sync() {
  if (state.syncing) return (again = true);
  if (!state.me || !navigator.onLine) return;
  state.syncing = true;
  state.error = null;
  emit();
  try {
    for (const t of [...state.me.teams]) await syncTeam(t.id);
    state.lastSync = Date.now();
    state.online = true;
    await Promise.all([
      meta('cursors', state.cursors),
      meta('fetched', state.fetched),
      meta('lastSync', state.lastSync),
      meta('types', state.types),
    ]);
  } catch (e: any) {
    state.error = e.message;
    if (e instanceof TypeError) state.online = false; // network failure
  } finally {
    state.syncing = false;
    emit();
    if (again) {
      again = false;
      sync();
    }
  }
}

/** Syncs until this item has reached the server (waits for a sync already on its way). Throws when it cannot. */
export async function flushItem(id: string) {
  for (let i = 0; i < 60; i++) {
    const it = state.items.get(id);
    if (it && !isPending(it)) return;
    if (it?.conflict) throw new Error(`${id} has a conflict – resolve it first.`);
    if (!navigator.onLine) throw new TypeError('offline');
    if (!state.syncing) await sync();
    else await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`${id} did not reach the server yet – try again in a moment.`);
}

async function syncTeam(tid: string) {
  const map = mapOf(tid);
  const sent = [...map.values()].filter((i) => isPending(i) && !i.conflict);
  const changes = sent.map((i): any => ({
    id: i.id,
    kind: i.kind,
    baseRev: i.baseRev,
    approve: i.approve,
    revoke: i.revoke,
    delete: i.del || undefined,
    fields:
      i.dirty && !i.del
        ? i.kind === 'doc'
          ? { title: i.title, body: i.body, links: i.links, pinned: !!i.pinned }
          : { title: i.title, body: i.body, links: i.links, specType: i.specType, implements: i.implements ?? null }
        : {},
    ls: i.localSeq,
  }));
  const fbSent: FbOp[] = [...(state.fbOps[tid] ?? [])];
  let data: any;
  try {
    data = await api('POST', `/api/teams/${tid}/sync`, {
      since: state.cursors[tid] ?? 0,
      fetchedSince: state.fetched[tid] ?? '',
      changes,
      gardenRev: state.garden[tid]?.rev ?? -1,
      sharingRev: state.sharing[tid]?.rev ?? -1,
      ...(fbSent.length ? { feedbackOps: fbSent.map(({ id, status, answer, reply }) => ({ id, status, answer, reply })) } : {}),
    });
  } catch (e: any) {
    if (e.status === 401) {
      state.sessionExpired = true;
      throw new Error('Session expired – sign in again to sync');
    }
    if (e.status === 404) return; // team no longer accessible; refreshMe will drop it
    throw e;
  }
  state.sessionExpired = false;

  // 1) pull: adopt server copies unless there are local changes waiting
  for (const srv of data.items) {
    const local = map.get(srv.id);
    if (local && isPending(local)) continue;
    if (srv.deleted) {
      if (local) {
        map.delete(srv.id);
        await forget(local);
      }
      continue;
    }
    const next = fromServer(srv, tid);
    if (dropped.has(srv.id)) next.del = true; // the user already removed it while the push was in flight
    map.set(srv.id, next);
    await persist(next);
  }
  // 2) push results
  for (const r of data.results) {
    const local = map.get(r.id);
    const ch = changes.find((c) => c.id === r.id);
    if (!local && r.status === 'applied' && r.item && dropped.has(r.id)) {
      // created on the server after the user removed it locally
      const back = fromServer(r.item, tid);
      back.del = true;
      map.set(r.id, back);
      await persist(back);
      continue;
    }
    if (!local || !ch) continue;
    if (r.status === 'applied') {
      if (r.deleted) {
        dropped.delete(r.id);
        map.delete(r.id);
        await forget(local);
        continue;
      }
      if (local.localSeq === ch.ls) {
        map.set(r.id, fromServer(r.item, tid));
        if (dropped.has(r.id)) map.get(r.id)!.del = true;
      } else Object.assign(local, serverMeta(r.item), { baseRev: r.item.rev, approve: false, revoke: false }); // edited meanwhile
    } else if (r.status === 'conflict') {
      local.conflict = r.server ?? { ...local, rev: 0, deleted: true };
    } else {
      local.syncError = r.message;
      if (local.del) local.del = false; // refused deletion: bring the item back
      if (r.forbidden) {
        local.approve = false;
        local.revoke = false;
      }
    }
    if (map.has(r.id)) await persist(map.get(r.id)!);
  }
  // agent reads: only the time changes, the item itself is not sent again
  for (const [id, at] of Object.entries((data.fetched ?? {}) as Record<string, string>)) {
    const it = map.get(id);
    if (it && it.fetchedAt !== at) {
      it.fetchedAt = at;
      await persist(it);
    }
  }
  if (typeof data.fetchedCursor === 'string') state.fetched[tid] = data.fetchedCursor;
  if (data.specTypes) state.types[tid] = data.specTypes;
  state.feedback[tid] = data.feedbackOpen ?? {};
  await adoptGarden(tid, data, fbSent);
  if (data.sharing) {
    state.sharing[tid] = data.sharing;
    await meta('sharing', state.sharing);
  }
  state.cursors[tid] = data.cursor;
  if (data.me) {
    state.me = data.me;
    await meta('me', data.me);
  }
  state.project = data.project;
  state.mcpUrl = data.mcpUrl;
  if (!state.me.teams.some((t: TeamInfo) => t.id === state.teamId)) pickTeam(null);
}

// ------------------------------------------------------------ glossary: global terms + term files
export async function loadGlobalGlossary() {
  try {
    const { terms } = await api('GET', '/api/glossary/global');
    if (JSON.stringify(terms) !== JSON.stringify(state.globalTerms)) {
      state.globalTerms = terms;
      await meta('globalTerms', terms);
      emit();
    }
  } catch {
    /* offline: keep the cached list */
  }
  return state.globalTerms;
}
export const parseOrigin = (o?: string | null) => {
  const m = /^global:([\w-]+)@(\d+)$/i.exec(o ?? '');
  return m ? { id: m[1], rev: Number(m[2]) } : null;
};

// The glossary is a folder of term files (docs/glossary/<folder>/<term>.md, shared/glossaryFiles.js). Sub-folders group terms;
// glossary/_proposed/ holds terms agents proposed until an approver accepts them.
export const termItems = (): Item[] => all('doc').filter((d) => isTermPath(d.id) && !!parseTermFile(d.body));
export const proposedItems = (): Item[] => all('doc').filter((d) => isProposedPath(d.id) && !!parseTermFile(d.body));
/** Folder paths of the glossary relative to glossary/ ("Billing", "Billing/Invoices"), sorted. */
export const glossaryFolders = (): string[] =>
  folderPaths()
    .filter((p) => p.startsWith(`${GLOSSARY_DIR}/`) && !isProposedPath(p))
    .map((p) => p.slice(GLOSSARY_DIR.length + 1))
    .sort((a, b) => a.localeCompare(b));
const findTerm = (name: string, except?: string) =>
  termItems().find((d) => d.id !== except && parseTermFile(d.body)!.term.toLowerCase() === name.trim().toLowerCase());
export const termByName = (name: string) => findTerm(name);
const cleanFolder = (f: string) =>
  String(f ?? '')
    .split('/')
    .map((x) => x.trim())
    .filter(Boolean)
    .map(folderSegment)
    .join('/');

export interface TermInput {
  term: string;
  body: string;
  aliases?: string[];
  avoid?: string[];
  distinct?: string[];
  see?: string[];
  folder?: string;
  origin?: string | null;
}
function checkTerm(t: TermInput, except?: string) {
  const term = t.term.trim();
  if (!term) throw new Error('Enter a term');
  if (term.length > 80) throw new Error('A term has 80 characters at most');
  if (/[[\]|]/.test(term)) throw new Error('Terms cannot contain [ ] or |');
  if (!t.body.trim()) throw new Error('Enter a definition');
  if (findTerm(term, except)) throw new Error(`“${term}” is already in the glossary`);
}

/** Every item that references `name` ([[name]], #[name], See also …) except `skip`, with the number of references. */
export function referencesTo(name: string, skip?: string): { item: Item; n: number }[] {
  return [...all('spec'), ...all('doc')]
    .filter((i) => i.id !== skip && !isProposedPath(i.id))
    .map((item) => ({ item, n: refsIn(item.id, item.body, name) }))
    .filter((x) => x.n > 0);
}
function rewriteAll(from: string, to: string | null, skip?: string) {
  for (const { item } of referencesTo(from, skip)) {
    const next = rewriteRefsIn(item.id, item.body, from, to);
    if (next !== item.body) edit(item.id, { body: next });
  }
}

/** Creates or changes a term file. `path` = the term's file when it exists; a new name or folder moves the file.
 *  `updateRefs` rewrites references to the old name everywhere, `keepAlias` keeps the old name as a synonym. Returns the (new) path. */
export function saveTerm(t: TermInput, opts: { path?: string; updateRefs?: boolean; keepAlias?: boolean } = {}): string {
  const old = opts.path ? get(opts.path) : undefined;
  const prev = old ? parseTermFile(old.body) : null;
  checkTerm(t, old?.id);
  const term = t.term.trim();
  const folder = cleanFolder(t.folder ?? (old ? termFolder(old.id) : ''));
  const renamed = !!prev && prev.term !== term;
  const aliases = [
    ...new Set([
      ...(t.aliases ?? []),
      ...(renamed && opts.keepAlias && prev!.term.toLowerCase() !== term.toLowerCase() ? [prev!.term] : []),
    ]),
  ].filter((a) => a.toLowerCase() !== term.toLowerCase());
  const body = formatTermFile({
    term,
    body: t.body,
    aliases,
    avoid: t.avoid ?? [],
    distinct: t.distinct ?? [],
    see: t.see ?? [],
    origin: t.origin !== undefined ? t.origin : (prev?.origin ?? null),
  });
  const sameName =
    old &&
    slugify(term) ===
      old.id
        .split('/')
        .pop()!
        .replace(/(-\d+)?\.md$/, '');
  const target =
    old && sameName && termFolder(old.id) === folder ? old.id : termPath(folder, term, (p: string) => p !== old?.id && !!get(p));
  if (!old) {
    createDoc(target, body);
    edit(target, { pinned: true });
  } else {
    if (body !== old.body) edit(old.id, { body });
    if (target !== old.id) {
      moveDoc(old.id, target);
      edit(target, { pinned: true });
    }
  }
  if (renamed && opts.updateRefs) rewriteAll(prev!.term, term, target);
  return target;
}

// Guardrails are a folder of rule files (docs/guardrails/<folder>/<rule>.md, shared/guardrailFiles.js), one rule per file. The server
// gives each rule its id (G1, G2 …); guardrails/_proposed/ holds rules agents proposed until an approver accepts them.
export interface RuleInput {
  rule: string;
  kind: 'always' | 'never';
  body?: string;
  folder?: string;
  see?: string[];
  /** teams with child teams: after this date (YYYY-MM-DD) the rule applies to them even before they accept the update; '' = never forced */
  requiredBy?: string | null;
}
/** Rule files on this device, by id number (rules not synced yet – no id – last). */
export const ruleItems = (): Item[] =>
  all('doc')
    .filter((d) => isRulePath(d.id) && !!parseRuleFile(d.body))
    .sort(
      (a, b) => (ruleNumber(parseRuleFile(a.body)!.id) || 1e9) - (ruleNumber(parseRuleFile(b.body)!.id) || 1e9) || a.id.localeCompare(b.id),
    );
export const proposedRuleItems = (): Item[] => all('doc').filter((d) => isProposedRulePath(d.id) && !!parseRuleFile(d.body));
/** Other files in the guardrails folder (notes kept by the migration, anything written by hand). */
export const guardrailNotes = (): Item[] =>
  all('doc').filter((d) => isGuardrailsPath(d.id) && !isProposedRulePath(d.id) && !parseRuleFile(d.body));
/** Folder paths below guardrails/ ("security", "security/keys"), sorted. */
export const ruleFolders = (): string[] =>
  folderPaths()
    .filter((p) => p.startsWith(`${GUARDRAILS_DIR}/`) && !isProposedRulePath(p))
    .map((p) => p.slice(GUARDRAILS_DIR.length + 1))
    .sort((a, b) => a.localeCompare(b));
function checkRule(r: RuleInput, except?: string) {
  const rule = r.rule.replace(/\s+/g, ' ').trim();
  if (!rule) throw new Error('Write the rule');
  if (rule.length > 400) throw new Error('A rule has 400 characters at most – put the reasons in the details');
  if (ruleItems().some((d) => d.id !== except && parseRuleFile(d.body)!.rule.toLowerCase() === rule.toLowerCase()))
    throw new Error('This rule exists already');
}
/** Creates or changes a rule file (`path` = its file when it exists; another folder moves it). The id stays; a new rule gets one from the server. Returns the path. */
export function saveRule(r: RuleInput, path?: string): string {
  const old = path ? get(path) : undefined;
  const prev = old ? parseRuleFile(old.body) : null;
  checkRule(r, old?.id);
  const folder = cleanFolder(r.folder ?? (old ? ruleFolder(old.id) : ''));
  const body = formatRuleFile({
    id: prev?.id ?? null,
    rule: r.rule,
    kind: r.kind,
    see: r.see ?? prev?.see ?? [],
    requiredBy: r.requiredBy === undefined ? (prev?.requiredBy ?? null) : r.requiredBy || null,
    body: r.body ?? prev?.body ?? '',
  });
  if (!old) {
    const target = rulePath(folder, r.rule, (p: string) => !!get(p));
    createDoc(target, body);
    edit(target, { pinned: true });
    return target;
  }
  if (body !== old.body) edit(old.id, { body });
  if (ruleFolder(old.id) === folder) return old.id;
  const target = rulePath(folder, r.rule, (p: string) => !!get(p));
  moveDoc(old.id, target);
  edit(target, { pinned: true });
  return target;
}
export const deleteRule = (path: string) => deleteItem(path);
/** An approver takes a proposed rule (optionally reworded) into the guardrails. */
export function acceptProposedRule(path: string, patch: Partial<RuleInput> = {}): string {
  if (!can('approve')) throw new Error('Only approvers accept proposed rules');
  const it = get(path);
  const p = it && parseRuleFile(it.body);
  if (!it || !p) throw new Error('This proposal no longer exists');
  const target = saveRule({ rule: p.rule, kind: p.kind, body: p.body, see: p.see, ...patch });
  deleteItem(path);
  return target;
}
export function declineProposedRule(path: string) {
  if (!can('approve')) throw new Error('Only approvers decline proposed rules');
  deleteItem(path);
}

/** Removes a term. References become plain text, or (merge) point to another term which takes over the name as a synonym. */
export function deleteTerm(path: string, mode: 'unlink' | 'merge' = 'unlink', into?: string) {
  const it = get(path);
  const t = it && parseTermFile(it.body);
  if (!it || !t) return;
  if (mode === 'merge' && into) {
    const target = termByName(into);
    if (!target) throw new Error(`“${into}” is not in the glossary`);
    const tt = parseTermFile(target.body)!;
    const aliases = [...new Set([...tt.aliases, t.term, ...t.aliases])].filter((a) => a.toLowerCase() !== tt.term.toLowerCase());
    edit(target.id, { body: formatTermFile({ ...tt, aliases }) });
    rewriteAll(t.term, tt.term, path);
  } else rewriteAll(t.term, null, path);
  deleteItem(path);
}

export function createGlossaryFolder(path: string) {
  const p = cleanFolder(path);
  if (!p) throw new Error('Give the folder a name');
  if (p.split('/')[0].startsWith('_')) throw new Error('Folder names cannot start with _');
  if (glossaryFolders().some((f) => f.toLowerCase() === p.toLowerCase())) throw new Error(`“${p}” already exists`);
  createFolder(`${GLOSSARY_DIR}/${p}`);
  return p;
}
export function renameGlossaryFolder(from: string, to: string) {
  const p = cleanFolder(to);
  if (!p) throw new Error('Give the folder a name');
  if (p.split('/')[0].startsWith('_')) throw new Error('Folder names cannot start with _');
  if (p.toLowerCase() !== from.toLowerCase() && glossaryFolders().some((f) => f.toLowerCase() === p.toLowerCase()))
    throw new Error(`“${p}” already exists`);
  moveFolder(`${GLOSSARY_DIR}/${from}`, `${GLOSSARY_DIR}/${p}`);
  for (const d of all('doc').filter((x) => x.id.startsWith(`${GLOSSARY_DIR}/${p}/`) && isTermPath(x.id)))
    if (!d.pinned) edit(d.id, { pinned: true });
  return p;
}
export function deleteGlossaryFolder(path: string) {
  if (!folderEmpty(`${GLOSSARY_DIR}/${path}`)) throw new Error('Move or delete the terms in this folder first');
  deleteFolder(`${GLOSSARY_DIR}/${path}`);
}

/** Adds terms (import from the global glossary or a file). mode: skip terms that exist, or overwrite them. */
export function importTerms(list: (TermInput & { origin?: string | null })[], mode: 'skip' | 'overwrite' = 'skip') {
  let added = 0,
    updated = 0,
    skipped = 0;
  for (const t of list) {
    const cur = findTerm(t.term);
    if (cur && mode === 'skip') {
      skipped++;
      continue;
    }
    try {
      const prev = cur ? parseTermFile(cur.body)! : null;
      saveTerm(
        {
          ...t,
          folder: t.folder ?? (cur ? termFolder(cur.id) : ''),
          avoid: t.avoid ?? prev?.avoid,
          distinct: t.distinct ?? prev?.distinct,
        },
        { path: cur?.id },
      );
      cur ? updated++ : added++;
    } catch {
      skipped++;
    }
  }
  return { added, updated, skipped };
}
export function importGlobalTerms(ids: string[], folder = '') {
  const picked = state.globalTerms.filter((g: any) => ids.includes(g.id));
  return importTerms(
    picked.map((g: any) => ({
      term: g.term,
      body: g.definition,
      aliases: g.aliases,
      see: g.see,
      folder,
      origin: `global:${g.id}@${g.rev}`,
    })),
  ).added;
}
/** Replace a term's text with the newer revision from the global glossary (words to avoid, folder and distinctions stay). */
export function updateFromGlobal(path: string, g: any) {
  const it = get(path);
  const t = it && parseTermFile(it.body);
  if (!it || !t) return;
  edit(path, { body: formatTermFile({ ...t, body: g.definition, aliases: g.aliases, see: g.see, origin: `global:${g.id}@${g.rev}` }) });
}
/** Keep the local text but stop offering this revision of the global term. */
export function keepLocalVersion(path: string, g: any) {
  const it = get(path);
  const t = it && parseTermFile(it.body);
  if (it && t) edit(path, { body: formatTermFile({ ...t, origin: `global:${g.id}@${g.rev}` }) });
}

/** Accepting a proposed term (approvers): it moves into a folder of the glossary and goes live like any term. */
export function acceptProposed(path: string, folder: string, patch: Partial<TermInput> = {}) {
  if (!can('approve')) throw new Error('Only approvers accept proposed terms');
  const it = get(path);
  const t = it && parseTermFile(it.body);
  if (!it || !t) throw new Error('This proposal no longer exists');
  const target = saveTerm({
    term: t.term,
    body: t.body,
    aliases: t.aliases,
    avoid: t.avoid,
    distinct: t.distinct,
    see: t.see,
    ...patch,
    folder,
  });
  deleteItem(path);
  return target;
}
/** Definition blocks ("Term" + ": …") in a spec or document: remove the one for `term`, or give it another name. */
export function dropDefinition(body: string, term: string) {
  const blocks = parseBlocks(body).filter((b: any) => !(b.type === 'def' && b.term.trim().toLowerCase() === term.trim().toLowerCase()));
  return serializeBlocks(blocks);
}
export function renameDefinition(body: string, term: string, name: string) {
  return serializeBlocks(
    parseBlocks(body).map((b: any) =>
      b.type === 'def' && b.term.trim().toLowerCase() === term.trim().toLowerCase() ? { ...b, term: name.trim() } : b,
    ),
  );
}
export function declineProposed(path: string) {
  if (!can('approve')) throw new Error('Only approvers decline proposed terms');
  deleteItem(path);
}

// ------------------------------------------------------------ garden: feedback, decisions, implementation reports
/** What an answer or a triage step does to an entry – the same rules as on the server, so the device can show it before the sync. */
export function applyOp(f: any, op: FbPatch, by?: string | null): any {
  const n = { ...f };
  if (op.reply !== undefined) n.reply = op.reply;
  if (op.answer !== undefined && op.answer !== null) {
    n.answer = op.answer;
    n.status = 'answered';
  } else if (op.status) {
    n.status = op.status;
    if (op.status === 'open' && f.kind === 'decision') n.answer = null;
  }
  if (n.status === 'open') {
    n.resolvedBy = null;
    n.resolvedAt = null;
  } else if (n.status !== f.status || !n.resolvedAt) {
    n.resolvedBy = by ?? n.resolvedBy ?? null;
    n.resolvedAt = new Date().toISOString();
  }
  return n;
}
let opSeq = Date.now();
const gardenOf = (tid: string): Garden => state.garden[tid] ?? (state.garden[tid] = { rev: -1, feedback: [], reports: {} });

/** Answer a decision or triage feedback. Works offline: shown at once, sent with the next sync. */
export function fbAct(entry: any, patch: FbPatch) {
  const tid = state.teamId;
  const g = gardenOf(tid);
  const ops: FbOp[] = state.fbOps[tid] ?? (state.fbOps[tid] = []);
  const prev = ops.find((o) => o.id === entry.id);
  const merged: FbOp = {
    id: entry.id,
    n: ++opSeq,
    reply: patch.reply ?? prev?.reply,
    ...(patch.answer !== undefined && patch.answer !== null
      ? { answer: patch.answer }
      : patch.status
        ? { status: patch.status }
        : { status: prev?.status, answer: prev?.answer }),
  };
  state.fbOps[tid] = [...ops.filter((o) => o.id !== entry.id), merged];
  const next = applyOp(g.feedback.find((f) => f.id === entry.id) ?? entry, patch, state.me?.name);
  g.feedback = g.feedback.some((f) => f.id === entry.id) ? g.feedback.map((f) => (f.id === entry.id ? next : f)) : [next, ...g.feedback];
  meta('garden', state.garden);
  meta('fbOps', state.fbOps);
  emit();
  sync();
  return next;
}

async function adoptGarden(tid: string, data: any, sent: FbOp[]) {
  const done = new Set(sent.map((o) => o.n));
  const left: FbOp[] = (state.fbOps[tid] ?? []).filter((o: FbOp) => !done.has(o.n)); // made while the request was on its way
  const refused = (data.fbResults ?? []).filter((r: any) => !r.ok);
  if (refused.length)
    state.gardenNotice = `${refused.length === 1 ? 'One answer was' : `${refused.length} answers were`} not accepted: ${refused[0].error}`;
  if (sent.length || left.length !== (state.fbOps[tid] ?? []).length) {
    state.fbOps[tid] = left;
    await meta('fbOps', state.fbOps);
  }
  if (data.garden) {
    const g: Garden = {
      rev: data.garden.rev,
      feedback: data.garden.feedback ?? [],
      reports: data.garden.reports ?? {},
      checks: data.garden.checks ?? {},
      agents: data.garden.agents,
      claims: data.garden.claims ?? {},
      steering: data.garden.steering ?? {},
      pairing: data.garden.pairing ?? { requests: [], suggestions: [], chats: [] },
      guardrailDrift: data.garden.guardrailDrift ?? {},
    };
    for (const op of left) g.feedback = g.feedback.map((f) => (f.id === op.id ? applyOp(f, op, state.me?.name) : f));
    state.garden[tid] = g;
    await meta('garden', state.garden);
  } else if (refused.length && state.garden[tid]) {
    state.garden[tid].rev = -1;
    again = true;
  } // what the device shows is wrong: fetch it again
}

const gardenFb = (): any[] | null => state.garden[state.teamId]?.feedback ?? null;
/** Everything that waits for a person, oldest first; decisions that block an agent come first. */
export const openDecisions = (): any[] =>
  (gardenFb() ?? [])
    .filter((f) => f.kind === 'decision' && f.status === 'open')
    .sort((a, b) => Number(b.blocking) - Number(a.blocking) || a.createdAt.localeCompare(b.createdAt));
export const answeredDecisions = (): any[] =>
  (gardenFb() ?? [])
    .filter((f) => f.kind === 'decision' && f.status === 'answered')
    .sort((a, b) => String(b.resolvedAt).localeCompare(String(a.resolvedAt)));
export const openFeedback = (): any[] =>
  (gardenFb() ?? []).filter((f) => f.kind !== 'decision' && f.status === 'open').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
export const specFeedback = (specId: string): any[] => (gardenFb() ?? []).filter((f) => f.specId === specId);
export const fbPending = (id?: string): number => (state.fbOps[state.teamId] ?? []).filter((o: FbOp) => !id || o.id === id).length;
export const latestReport = (specId: string): any | null => state.garden[state.teamId]?.reports?.[specId] ?? null;
/** The re-runnable checks of a spec with the state of their last run (also offline). */
export const specChecks = (specId: string): any[] => state.garden[state.teamId]?.checks?.[specId] ?? [];
/** The agents the server has seen (last MCP call, open claims), or null before the first sync with a server that reports them. */
export const gardenAgents = (): any[] | null => state.garden[state.teamId]?.agents ?? null;
/** The live claim on a spec: which agent builds it, until when. A claim that ran out since the last sync no longer counts. */
export const specClaim = (specId: string): any | null => {
  const c = state.garden[state.teamId]?.claims?.[specId];
  return c && Date.parse(c.until) > Date.now() ? c : null;
};
/** Guardrail ids added or reworded since the spec's implemented report (the agent has to check its code against them). */
export const specDrift = (specId: string): string[] => state.garden[state.teamId]?.guardrailDrift?.[specId] ?? [];
/** Priority, hold and dependencies a person set for a spec (defaults when nobody did). */
export const specSteering = (specId: string): Steering =>
  state.garden[state.teamId]?.steering?.[specId] ?? { priority: 'normal', hold: false, depends: [] };
/** Saves steering on the server (needs a connection) and keeps the answer for offline use. */
export async function steer(specId: string, patch: Partial<Steering>) {
  const tid = state.teamId;
  const r: any = await api('PATCH', `/api/teams/${tid}/steering/${encodeURIComponent(specId)}`, patch);
  const g = state.garden[tid];
  if (g) {
    g.steering = r.all;
    await meta('garden', state.garden);
  }
  emit();
  return r.steering as Steering;
}
/** The second gate: an approver accepts what the agent reported as implemented, or sends it back with a note. Needs a connection. */
export async function reviewBuild(
  specId: string,
  body: { verdict: 'accepted' | 'returned'; note?: string; criteria?: string[]; reportId?: string },
) {
  const tid = state.teamId;
  const r: any = await api('POST', `/api/teams/${tid}/reviews/${encodeURIComponent(specId)}`, body);
  const g = state.garden[tid];
  if (g) {
    g.reports = { ...g.reports, [specId]: r.report };
    await meta('garden', state.garden);
  }
  emit();
  return r.report;
}
/** Outcome checks that missed their target and that nobody has looked at since (they wait on Today). */
export const outcomesOffTarget = (): any[] =>
  Object.values<any[]>(state.garden[state.teamId]?.checks ?? {})
    .flat()
    .filter((c) => c.outcome && c.needsAttention);
/** A person saw that an outcome is off target: it leaves Today until it fails anew after passing. Needs a connection. */
export async function ackOutcome(specId: string, name: string) {
  const tid = state.teamId;
  const r: any = await api('POST', `/api/teams/${tid}/outcomes/${encodeURIComponent(specId)}/ack`, { name });
  const g = state.garden[tid];
  if (g) {
    g.checks = { ...g.checks, [specId]: (g.checks[specId] ?? []).map((c: any) => (c.name === name ? r.check : c)) };
    await meta('garden', state.garden);
  }
  emit();
  return r.check;
}
// ---- writing specs together with an agent (needs a connection; what the server knows is kept for offline reading)
const pairingOf = () => state.garden[state.teamId]?.pairing ?? { requests: [], suggestions: [], chats: [] };
/** Open requests for help (all, or of one spec). */
export const openRequests = (specId?: string): any[] => pairingOf().requests.filter((r: any) => !specId || r.specId === specId);
/** Open suggestions of agents for a spec draft. */
export const openSuggestions = (specId?: string): any[] => pairingOf().suggestions.filter((x: any) => !specId || x.specId === specId);
/** Open conversations (all, or of one spec); waitingFor says whose turn it is. */
export const openChats = (specId?: string): any[] => pairingOf().chats.filter((c: any) => !specId || c.specId === specId);
/** Fetches the garden again soon, so lists that changed on the server show up. */
async function refreshGarden() {
  const g = state.garden[state.teamId];
  if (g) g.rev = -1;
  await sync();
}
export async function askAgent(body: { specId: string; task?: string; kind?: string; feedbackId?: string; checkName?: string }) {
  await flushItem(body.specId); // a draft made on this device has to reach the server first
  const r: any = await teamApi('POST', '/requests', body);
  await refreshGarden();
  return r.request;
}
export async function withdrawRequest(id: string) {
  await teamApi('POST', `/requests/${encodeURIComponent(id)}/withdraw`);
  await refreshGarden();
}
/** Applies (or discards) sections of a suggestion; "#title" stands for the title. The draft comes back through sync. */
export async function decideSuggestion(id: string, verdict: 'apply' | 'discard', sections?: string[]) {
  const r: any = await teamApi('POST', `/suggestions/${encodeURIComponent(id)}/${verdict}`, sections ? { sections } : {});
  await refreshGarden();
  return r as { suggestion: any; stale: string[] };
}
export async function startChat(body: { specId: string; text?: string; topic?: string; kind?: 'chat' | 'interview' }) {
  await flushItem(body.specId); // a draft made on this device has to reach the server first
  const r: any = await teamApi('POST', '/chats', body);
  await refreshGarden();
  return r.chat;
}
export const readChat = (id: string, after = 0): Promise<any> => teamApi('GET', `/chats/${encodeURIComponent(id)}?after=${after}`);
export const sendChat = (id: string, text: string): Promise<any> => teamApi('POST', `/chats/${encodeURIComponent(id)}/messages`, { text });
export async function closeChat(id: string) {
  await teamApi('POST', `/chats/${encodeURIComponent(id)}/close`);
  await refreshGarden();
}
export const dismissGardenNotice = () => {
  state.gardenNotice = null;
  emit();
};

/** Open entries on a spec (feedback and decisions). From the offline copy, so it follows what was done on this device. */
export const feedbackCount = (specId: string): number => {
  const g = gardenFb();
  return g ? g.filter((f) => f.specId === specId && f.status === 'open').length : (state.feedback?.[state.teamId]?.[specId] ?? 0);
};
export const feedbackTotal = (): number => {
  const g = gardenFb();
  return g
    ? g.filter((f) => f.status === 'open').length
    : Object.values<number>(state.feedback?.[state.teamId] ?? {}).reduce((a, b) => a + b, 0);
};

// ------------------------------------------------------------ sharing between teams (docs/SHARED-SPECS.md)
export type SharingView = {
  rev: number;
  parent: TeamBrief | null;
  ancestors: TeamBrief[];
  children: TeamBrief[];
  links: {
    incoming: { team: TeamBrief; requestedBy: string | null; at: string }[];
    outgoing: { team: TeamBrief; requestedBy: string | null; at: string }[];
  };
  foundationVersion: number;
  inherited: Inherited[];
  shares: any[];
  sharedWith: any[];
  implementedBy: Record<string, { rows: any[]; done: boolean }>;
  teams: TeamBrief[];
};
export type TeamBrief = { id: string; key: string; name: string };
export type Inherited = {
  team: TeamBrief;
  pinned: number;
  newest: number;
  acceptedBy: string | null;
  acceptedAt: string | null;
  files: { id: string; body: string }[];
  rules: any[];
  terms: any[];
  docs: { id: string; body: string; team: string }[];
  forced: string[];
  update: null | {
    version: number;
    at: string | null;
    since: string | null;
    changes: { id: string; change: string }[];
    required: { id: string; text: string; requiredBy: string }[];
  };
};
const EMPTY_SHARING: SharingView = {
  rev: -1,
  parent: null,
  ancestors: [],
  children: [],
  links: { incoming: [], outgoing: [] },
  foundationVersion: 0,
  inherited: [],
  shares: [],
  sharedWith: [],
  implementedBy: {},
  teams: [],
};
/** What the active team inherits and shares (from the last sync; kept for offline use). */
export const sharing = (): SharingView => state.sharing[state.teamId] ?? EMPTY_SHARING;
async function adoptSharing(data: any) {
  if (!data?.sharing) return data;
  state.sharing[state.teamId] = data.sharing;
  await meta('sharing', state.sharing);
  emit();
  return data;
}
export const loadSharing = async () => adoptSharing(await teamApi('GET', '/sharing'));
const sharingCall = async (method: string, path: string, body?: unknown) => adoptSharing(await teamApi(method, path, body));
export const requestChild = (key: string) => sharingCall('POST', '/children', { key });
export const removeChild = (id: string) => sharingCall('POST', `/children/${id}/remove`);
export const acceptParent = (id: string) => sharingCall('POST', `/parent/${id}/accept`);
export const declineParent = (id: string) => sharingCall('POST', `/parent/${id}/decline`);
export const unlinkParent = () => sharingCall('POST', '/parent/unlink');
export const acceptFoundation = (ancestorId: string, version?: number) =>
  sharingCall('POST', `/foundation/${ancestorId}/accept`, { version });
export const foundationDiff = async (ancestorId: string, from: number, to: number) =>
  (await teamApi('GET', `/foundation/${ancestorId}/diff?from=${from}&to=${to}`)).changes as {
    id: string;
    change: string;
    before?: string;
    after?: string;
  }[];
export const shareItem = (itemId: string, audience: 'children' | 'descendants' | 'teams', teams: string[] = []) =>
  sharingCall('POST', '/shares', { itemId, audience, teams });
export const unshareItem = (itemId: string) => sharingCall('POST', '/shares/remove', { itemId });
export const answerShare = (ownerId: string, itemId: string, accept: boolean) =>
  sharingCall('POST', '/shared/answer', { owner: ownerId, itemId, accept });
/** One version of an item another team shared, with its versions (online only). */
export const sharedItem = async (ref: string, version?: number) =>
  teamApi('GET', `/shared/item?ref=${encodeURIComponent(ref)}${version ? `&version=${version}` : ''}`);
async function pullNow() {
  try {
    await sync();
  } catch {
    /* the next sync brings it */
  }
}
export async function adopt(ref: string, as?: string) {
  const r = await teamApi('POST', '/adopt', { ref, as });
  await pullNow();
  return r.item;
}
export async function adoptInherited(teamKey: string, file: string) {
  const r = await adoptSharing(await teamApi('POST', '/foundation/adopt', { team: teamKey, file }));
  await pullNow();
  return r.item;
}

/** "@API/api/payments.yaml@v4" -> { key, id, version } */
export const parseSharedRef = (ref: string) => {
  const m = /^@([A-Za-z][A-Za-z0-9]{1,7})\/(.+?)(?:@v(\d+))?$/.exec(String(ref ?? ''));
  return m ? { key: m[1].toUpperCase(), id: m[2], version: m[3] ? Number(m[3]) : null } : null;
};
export const isSharedRef = (s: string) => String(s ?? '').startsWith('@');
/** Items of other teams this team may link: [{ ref, owner, id, kind, title, newest, versions }] (accepted shares only). */
export const sharedItems = () =>
  sharing()
    .sharedWith.filter((s: any) => s.accepted)
    .flatMap((s: any) => s.items.map((i: any) => ({ ...i, owner: s.owner, ref: `@${s.owner.key}/${i.id}` })));
/** The newest version of a shared item this device knows (0 when the item is unknown). */
export const newestShared = (ref: string) => {
  const r = parseSharedRef(ref);
  return (r && sharedItems().find((i: any) => i.owner.key === r.key && i.id === r.id)?.newest) || 0;
};
export function addSharedLink(specId: string, ref: string) {
  const s = state.items.get(specId)!;
  const r = parseSharedRef(ref)!;
  const v = r.version ?? newestShared(ref);
  const full = `@${r.key}/${r.id}${v ? `@v${v}` : ''}`;
  const rest = s.links.filter((l: string) => parseSharedRef(l)?.id !== r.id || parseSharedRef(l)?.key !== r.key);
  edit(specId, { links: [...rest, full] });
}
/** Moves a link to another version ("Update link"): a draft change an approver lets bloom. */
export function updateSharedLink(specId: string, ref: string, version: number) {
  const s = state.items.get(specId)!;
  const r = parseSharedRef(ref)!;
  edit(specId, { links: s.links.map((l: string) => (l === ref ? `@${r.key}/${r.id}@v${version}` : l)) });
}
export const setImplements = (specId: string, value: string | null) => edit(specId, { implements: value || null });
/** Specs of this team that link a version of a shared item older than the newest. */
export const linkUpdates = () =>
  all('spec').flatMap((s) =>
    s.links
      .filter(isSharedRef)
      .map((l: string) => ({ spec: s, ref: l, have: parseSharedRef(l)?.version ?? 0, newest: newestShared(l) }))
      .filter((x: any) => x.have && x.newest > x.have),
  );
