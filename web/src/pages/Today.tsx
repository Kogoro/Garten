import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { parseTermFile } from '@shared/glossaryFiles.js';
import { parseRuleFile } from '@shared/guardrailFiles.js';
import { DecisionCard, FbItem, useFbAct } from '../feedback';
import { Bar, Shell } from '../Shell';
import { Fab } from '../Fab';
import { NewSpecSheet } from '../sheets';
import { GrowthIcon, STAGE_NAME, STAGE_TIP, stageOf, type Stage } from '../growth';
import { awaitsApproval } from '../lib';
import { useTeamInfo } from '../hooks';
import { Icon, ago, toast, touched, useStore } from '../ui';
import { ApproveButton } from './ItemEditor';
import { ReportSheet, implState } from '../reports';
import { specOutcomes } from '@shared/criteria.js';
import { AskAgentSheet, specReadiness } from '../pairing';
import type { Item } from '../store/types';

/** The name of an agent, from a report or question (via), a claim (by) or the server's agent list (name). */
const who = (x: any) => String(x?.via ?? x?.by ?? x?.name ?? x?.author ?? 'An agent').replace(/^(token|agent):\s*/i, '');
const BED = 5;

type Card = {
  key: string;
  kind: 'decision' | 'feedback' | 'approve' | 'review' | 'outcome' | 'chat' | 'suggestion' | 'term' | 'rule';
  agent: boolean;
  node: ReactNode;
};

/** Everything that waits for a person, most urgent first: decisions (blocking first), feedback, sprouts to let bloom, builds to review,
 * outcomes off target, proposals. */
function useCards(openReport: (specId: string) => void = () => {}): Card[] {
  const S = useStore();
  const act = useFbAct();
  const approver = S.can('approve');
  const cards: Card[] = [];
  S.openDecisions().forEach((f) =>
    cards.push({ key: `d:${f.id}`, kind: 'decision', agent: true, node: <DecisionCard f={f} showSpec act={act} /> }),
  );
  S.openFeedback().forEach((f) =>
    cards.push({ key: `f:${f.id}`, kind: 'feedback', agent: true, node: <FbItem f={f} showSpec act={act} /> }),
  );
  if (approver) {
    S.all('spec')
      .filter((x) => awaitsApproval(S, x) && !x.approve)
      .sort((a, b) => touched(b) - touched(a))
      .forEach((x) => cards.push({ key: `a:${x.id}`, kind: 'approve', agent: false, node: <ApproveCard i={x} /> }));
    S.all('spec')
      .filter((x) => x.status === 'approved' && implState(x, S.latestReport(x.id)).review === 'waiting')
      .sort((a, b) => Date.parse(S.latestReport(a.id).createdAt) - Date.parse(S.latestReport(b.id).createdAt))
      .forEach((x) => cards.push({ key: `v:${x.id}`, kind: 'review', agent: true, node: <ReviewCard i={x} onOpen={openReport} /> }));
  }
  if (S.can('write')) {
    // writing specs together: an agent waits for an answer in a conversation, or suggests changes to a draft
    S.openChats()
      .filter((c) => c.waitingFor === 'person')
      .forEach((c) => cards.push({ key: `c:${c.id}`, kind: 'chat', agent: true, node: <ChatCard c={c} /> }));
    const bySpec = new Map<string, any[]>();
    for (const sg of S.openSuggestions()) bySpec.set(sg.specId, [...(bySpec.get(sg.specId) ?? []), sg]);
    bySpec.forEach((list, specId) =>
      cards.push({ key: `s:${specId}`, kind: 'suggestion', agent: true, node: <SuggestionCard specId={specId} list={list} /> }),
    );
  }
  if (S.can('write'))
    S.outcomesOffTarget().forEach((c) =>
      cards.push({ key: `o:${c.specId}:${c.name}`, kind: 'outcome', agent: false, node: <OutcomeCard c={c} /> }),
    );
  if (approver) {
    S.proposedItems().forEach((d) => cards.push({ key: `t:${d.id}`, kind: 'term', agent: true, node: <ProposalCard d={d} kind="term" /> }));
    S.proposedRuleItems().forEach((d) =>
      cards.push({ key: `r:${d.id}`, kind: 'rule', agent: true, node: <ProposalCard d={d} kind="rule" /> }),
    );
  }
  return cards;
}

function ApproveCard({ i }: { i: Item }) {
  const S = useStore();
  return (
    <article className="tcard" data-spec={i.id}>
      <div className="tc-from">
        {i.updatedBy && <span className="who">{i.updatedBy.trim()[0]?.toUpperCase()}</span>}
        <span>
          {i.updatedBy ? `${i.updatedBy} · ` : ''}
          <span className="mono">{i.id}</span> · {ago(touched(i))}
        </span>
      </div>
      <h2 className="tc-title">{i.title} is ready to bloom</h2>
      <p className="muted">
        {i.status === 'approved' ? `Edited since v${i.version}.` : 'A seed with a title.'} Once it blooms, agents can read it.
        {(() => {
          const r = specReadiness(S, i);
          return r.ready
            ? ' Ready: agents can build it without asking.'
            : ` ${r.warnings} readiness warning${r.warnings === 1 ? '' : 's'}.`;
        })()}
      </p>
      <div className="tc-acts">
        <Link className="btn" to={`/spec/${encodeURIComponent(i.id)}`}>
          Read
        </Link>
        <ApproveButton i={i} S={S} />
      </div>
    </article>
  );
}

/** An agent reports a spec as built: an approver accepts it or sends it back (the second gate, after Let it bloom). */
function ReviewCard({ i, onOpen }: { i: Item; onOpen: (specId: string) => void }) {
  const S = useStore();
  const r = S.latestReport(i.id);
  const c: any[] = r?.criteria ?? [];
  const v = r?.verification;
  return (
    <article className="tcard" data-review={i.id}>
      <div className="tc-from">
        <span className="who agent">
          <Icon name="agent" size={13} />
        </span>
        <span>
          {who(r)} · <span className="mono">{i.id}</span> · {ago(Date.parse(r.createdAt))}
        </span>
      </div>
      <h2 className="tc-title">
        {i.title} v{r.specVersion} is built – take a look
      </h2>
      <p className="muted">
        {String(r.summary).split('\n')[0].slice(0, 200)}
        {c.length ? ` · ${c.filter((x) => x.status === 'met').length} of ${c.length} criteria met` : ''}
        {v?.verified ? `, ${v.verified} verified by checks` : ''}
        {v?.failing ? ` · ${v.failing} with a failing check` : ''}
      </p>
      <div className="tc-acts">
        <button type="button" className="btn primary" data-act="review-open" onClick={() => onOpen(i.id)}>
          Review
        </button>
      </div>
    </article>
  );
}

/** An agent waits for an answer in a conversation about a spec (it started it, or it answered). */
function ChatCard({ c }: { c: any }) {
  const S = useStore();
  const spec = S.get(c.specId);
  return (
    <article className="tcard" data-chat={c.id}>
      <div className="tc-from">
        <span className="who agent">
          <Icon name="agent" size={13} />
        </span>
        <span>
          {c.last?.author ?? c.starter ?? 'An agent'} · <span className="mono">{c.specId}</span>
          {c.last?.at ? ` · ${ago(Date.parse(c.last.at))}` : ''}
        </span>
      </div>
      <h2 className="tc-title">
        {c.startedBy === 'agent' && c.last?.seq === 1 ? 'An agent wants to talk' : 'The agent answered'}: {c.topic}
      </h2>
      <p className="muted">{c.last ? `“${String(c.last.text).slice(0, 220)}”` : spec?.title}</p>
      <div className="tc-acts">
        <Link className="btn primary" data-act="chat-open" to={`/spec/${encodeURIComponent(c.specId)}?chat=${encodeURIComponent(c.id)}`}>
          Answer
        </Link>
      </div>
    </article>
  );
}

/** An agent suggests changes to a draft: a person applies or discards them in the spec. */
function SuggestionCard({ specId, list }: { specId: string; list: any[] }) {
  const S = useStore();
  const spec = S.get(specId);
  const n = list.reduce((a, sg) => a + sg.sections.filter((x: any) => x.state === 'open').length + (sg.title ? 1 : 0), 0);
  return (
    <article className="tcard" data-suggestions={specId}>
      <div className="tc-from">
        <span className="who agent">
          <Icon name="agent" size={13} />
        </span>
        <span>
          {list[0].via ?? list[0].author ?? 'An agent'} · <span className="mono">{specId}</span> ·{' '}
          {ago(Date.parse(list[list.length - 1].createdAt))}
        </span>
      </div>
      <h2 className="tc-title">
        {n} suggested change{n === 1 ? '' : 's'} to {spec?.title || specId}
      </h2>
      <p className="muted">
        {list
          .flatMap((sg) => sg.sections.filter((x: any) => x.state === 'open').map((x: any) => x.name || 'Intro'))
          .slice(0, 6)
          .join(' · ')}
        . Apply or discard them section by section.
      </p>
      <div className="tc-acts">
        <Link className="btn primary" data-act="suggestions-open" to={`/spec/${encodeURIComponent(specId)}`}>
          Review
        </Link>
      </div>
    </article>
  );
}

/** An outcome measured in use missed its target: back to the people who write the spec (the closed loop). */
function OutcomeCard({ c }: { c: any }) {
  const S = useStore();
  const spec = S.get(c.specId);
  const o = spec ? specOutcomes(spec.body).find((x) => x.id === c.outcome) : null;
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState(false);
  const ack = async () => {
    setBusy(true);
    try {
      await S.ackOutcome(c.specId, c.name);
    } catch (e: any) {
      toast(e instanceof TypeError ? 'This needs a connection to the server.' : e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <article className="tcard" data-outcome={`${c.specId}:${c.outcome}`}>
      <div className="tc-from">
        <span className="who">
          <Icon name="warn" size={13} />
        </span>
        <span>
          {c.last?.source === 'ci' ? 'Measured by CI' : 'Measured'} · <span className="mono">{c.specId}</span>
          {c.last?.at ? ` · ${ago(Date.parse(c.last.at))}` : ''}
        </span>
      </div>
      <h2 className="tc-title">
        {spec?.title ?? c.specId} misses its outcome {c.outcome}
      </h2>
      <p className="muted">
        {o ? `“${o.text}”` : c.name}
        {c.last?.value ? ` · measured ${c.last.value}` : ''}
        {c.expect ? ` · target ${c.expect}` : ''}. Change the spec, or note that you saw it.
      </p>
      <div className="tc-acts">
        <Link className="btn primary" to={`/spec/${encodeURIComponent(c.specId)}`}>
          Open spec
        </Link>
        {spec && (
          <button type="button" className="btn" data-act="outcome-ask" onClick={() => setAsk(true)}>
            Ask an agent
          </button>
        )}
        <button type="button" className="btn" data-act="outcome-ack" disabled={busy} onClick={ack}>
          Seen
        </button>
      </div>
      {ask && <AskAgentSheet specId={c.specId} checkName={c.name} onClose={() => setAsk(false)} />}
    </article>
  );
}

function ProposalCard({ d, kind }: { d: Item; kind: 'term' | 'rule' }) {
  const t = kind === 'term' ? parseTermFile(d.body) : null;
  const r = kind === 'rule' ? parseRuleFile(d.body) : null;
  const by = (t ?? r)?.proposedBy ?? 'An agent';
  const to = kind === 'term' ? `/glossary/~proposed/${encodeURIComponent(d.id)}` : `/guardrails/${encodeURIComponent(d.id)}`;
  return (
    <article className="tcard" data-proposal={d.id}>
      <div className="tc-from">
        <span className="who agent">
          <Icon name="agent" size={13} />
        </span>
        <span>
          {by}
          {(t ?? r)?.from ? (
            <>
              {' '}
              from <span className="mono">{(t ?? r)!.from}</span>
            </>
          ) : null}
        </span>
      </div>
      <h2 className="tc-title">{kind === 'term' ? `${by} proposes a word: ${t?.term}` : `${by} proposes a guardrail`}</h2>
      <p className="muted">{kind === 'term' ? String(t?.body ?? '').split('\n')[0] : r?.rule}</p>
      <div className="tc-acts">
        <Link className="btn primary" to={to}>
          Review
        </Link>
      </div>
    </article>
  );
}

function headline(cards: Card[]) {
  if (!cards.length)
    return (
      <>
        Nothing waits for you. <em>The garden grows.</em>
      </>
    );
  const q = cards.filter((c) => c.kind === 'decision' || c.kind === 'feedback').length,
    a = cards.filter((c) => c.kind === 'approve').length,
    v = cards.filter((c) => c.kind === 'review').length,
    o = cards.filter((c) => c.kind === 'outcome').length,
    w = cards.filter((c) => c.kind === 'chat' || c.kind === 'suggestion').length,
    p = cards.length - q - a - v - o - w;
  const parts = [
    q && `${q} question${q > 1 ? 's' : ''} from agents`,
    a && `${a} approval${a > 1 ? 's' : ''}`,
    v && `${v} build${v > 1 ? 's' : ''} to review`,
    o && `${o} outcome${o > 1 ? 's' : ''} off target`,
    w && `${w} thing${w > 1 ? 's' : ''} to write with an agent`,
    p && `${p} proposal${p > 1 ? 's' : ''}`,
  ].filter(Boolean) as string[];
  if (parts.length > 2)
    return (
      <>
        <em>{cards.length} things</em> wait for you.
      </>
    );
  return (
    <>
      <em>{parts.join(' and ')}</em> wait{cards.length > 1 ? '' : 's'} for you.
    </>
  );
}

/** One line on what the agents do: who is at work, what happened last. Opens Agents. */
function AgentLine() {
  const S = useStore();
  const seen = S.gardenAgents() ?? [];
  const working = seen.filter((a: any) => a.claims?.some((c: any) => Date.parse(c.until) > Date.now())).length;
  const needs = S.feedbackTotal();
  const last = S.all('spec')
    .map((s) => ({ s, r: S.latestReport(s.id) }))
    .filter((x) => x.r)
    .sort((a, b) => Date.parse(b.r.createdAt) - Date.parse(a.r.createdAt))[0];
  const paused = !!S.team()?.agentPaused;
  return (
    <Link className="agentline" to="/activity" data-act="agent-line">
      <span className={`adot ${paused ? 'waiting' : working ? 'busy' : ''}`} aria-hidden="true" />
      <span className="txt">
        <b>{paused ? 'Agents paused' : `${working || 'No'} agent${working === 1 ? '' : 's'} working`}</b>
        {' · '}
        <b id="gd-needs">{needs}</b> waiting for you
        {last ? ` · ${who(last.r)} reported on ${last.s.id}, ${ago(Date.parse(last.r.createdAt))}` : ''}
      </span>
      <Icon name="chevron" size={14} />
    </Link>
  );
}

/** Notices that need a person now: paused agents, a failed push, work that waits to sync, a rejected change. */
function Notices() {
  const S = useStore();
  const { info } = useTeamInfo();
  const paused = !!S.team()?.agentPaused;
  const git = info?.git;
  const queued = S.all('spec').filter((x) => x.approve);
  const waiting = S.fbPending();
  const sh = S.sharing();
  const asks = S.can('admin') ? sh.links.incoming : [];
  const offers = S.can('approve') ? sh.sharedWith.filter((x: any) => !x.accepted) : [];
  const updates = sh.inherited.filter((a) => a.update);
  const linkUpd = S.linkUpdates();
  const sharingNews = asks.length + offers.length + updates.length + linkUpd.length;
  return (
    <>
      {sharingNews > 0 && (
        <section className="card warn" id="gd-sharing" role="status">
          <span style={{ color: 'var(--amber)' }}>
            <Icon name="link" size={18} />
          </span>
          <div className="grow">
            <b>
              {[
                asks.length && `${asks.map((a) => a.team.name).join(', ')} want${asks.length === 1 ? 's' : ''} to be your parent team`,
                updates.length && `New foundation from ${updates.map((a) => a.team.key).join(', ')}`,
                offers.length && `${offers.length} share${offers.length === 1 ? '' : 's'} from other teams`,
                linkUpd.length && `Update available for ${linkUpd.length} link${linkUpd.length === 1 ? '' : 's'}`,
              ]
                .filter(Boolean)
                .join(' · ')}
            </b>
            <span>
              {updates.some((a) => a.update!.required.length)
                ? 'Some parent rules are required by a date and apply by themselves then.'
                : linkUpd.length && !asks.length && !offers.length && !updates.length
                  ? linkUpd.map((x) => `${x.spec.id}: ${x.ref.replace(/@v\d+$/, '')} v${x.newest}`).join(', ')
                  : 'Accepting changes what your agents work with.'}
            </span>
          </div>
          <Link
            className="btn small"
            style={{ flex: 'none' }}
            to={asks.length || offers.length || updates.length ? '/team?tab=sharing' : `/spec/${encodeURIComponent(linkUpd[0].spec.id)}`}
          >
            Review
          </Link>
        </section>
      )}
      {paused && (
        <section className="card warn" id="gd-paused" role="status">
          <span style={{ color: 'var(--amber)' }}>
            <Icon name="warn" size={18} />
          </span>
          <div className="grow">
            <b>Agents are paused</b>
            <span>They get an empty work list until someone resumes them under Agents.</span>
          </div>
        </section>
      )}
      {!!git?.url && git.lastOk === false && (
        <section className="card bad" id="gd-git" role="status">
          <span style={{ color: 'var(--red)' }}>
            <Icon name="warn" size={18} />
          </span>
          <div className="grow">
            <b>The last Git push failed</b>
            <span>
              {String(git.lastError ?? 'The team repository could not be pushed.')
                .split('\n')[0]
                .slice(0, 160)}
            </span>
          </div>
          <Link className="btn small" style={{ flex: 'none' }} to="/activity">
            Agents
          </Link>
        </section>
      )}
      {queued.length > 0 && (
        <section className="card warn" id="gd-queued">
          <span style={{ color: 'var(--amber)' }}>
            <Icon name="up" size={18} />
          </span>
          <div className="grow">
            <b>
              {queued.length} spec{queued.length === 1 ? '' : 's'} bloom{queued.length === 1 ? 's' : ''} after sync
            </b>
            <span>{queued.map((x) => x.id).join(', ')}</span>
          </div>
        </section>
      )}
      {waiting > 0 && (
        <section className="card warn" id="gd-waiting">
          <span style={{ color: 'var(--amber)' }}>
            <Icon name="up" size={18} />
          </span>
          <div className="grow">
            <b>
              {waiting} answer{waiting === 1 ? '' : 's'} waiting to sync
            </b>
            <span>{S.state.online ? 'Sending…' : 'Sent as soon as the server is reachable.'}</span>
          </div>
        </section>
      )}
      {S.state.gardenNotice && (
        <section className="card bad" id="gd-notice">
          <span style={{ color: 'var(--red)' }}>
            <Icon name="warn" size={18} />
          </span>
          <div className="grow">
            <b>Not accepted by the server</b>
            <span>{S.state.gardenNotice}</span>
          </div>
          <button className="btn small" style={{ flex: 'none' }} onClick={S.dismissGardenNotice}>
            OK
          </button>
        </section>
      )}
    </>
  );
}

/** The stack: one card at a time; "Later" puts it at the back; answered cards leave and the next one rises. */
function Deck({ cards }: { cards: Card[] }) {
  const [later, setLater] = useState<string[]>([]);
  const order = useMemo(() => {
    const rank = (k: string) => later.indexOf(k);
    return [...cards].sort((a, b) => rank(a.key) - rank(b.key));
  }, [cards, later]);
  if (!order.length) return null;
  const top = order[0];
  return (
    <div className="deck" id="gd-needs-list" data-left={Math.min(order.length - 1, 2)}>
      <div className="deck-card" key={top.key} data-kind={top.kind}>
        <div className="deck-pos">
          {order.length > 1 ? (
            <Link to="/queue" className="ref">
              1 of {order.length} · See all
            </Link>
          ) : (
            <span>1 of 1</span>
          )}
          {order.length > 1 && (
            <button
              type="button"
              className="skip-later"
              data-act="later"
              onClick={() => setLater((l) => [...l.filter((k) => k !== top.key), top.key])}
            >
              Later
            </button>
          )}
        </div>
        {top.node}
      </div>
    </div>
  );
}

/** The decisions answered on this device or lately: an answer can still be changed or written into the spec. */
function Answered() {
  const S = useStore();
  const act = useFbAct();
  const recent = S.answeredDecisions()
    .filter((d) => !d.resolvedAt || Date.now() - Date.parse(d.resolvedAt) < 7 * 86400_000)
    .slice(0, 3);
  if (!recent.length) return null;
  return (
    <details
      className="answered"
      id="gd-answered"
      open={S.fbPending() > 0 || recent.some((d) => !d.resolvedAt || Date.now() - Date.parse(d.resolvedAt) < 86400_000)}
    >
      <summary>Recently answered · {recent.length}</summary>
      <div className="fb-list">
        {recent.map((d) => (
          <DecisionCard key={d.id} f={d} showSpec act={act} />
        ))}
      </div>
    </details>
  );
}

function Beds() {
  const S = useStore();
  const [newSpec, setNewSpec] = useState(false);
  const specs = S.all('spec').sort((a, b) => touched(b) - touched(a));
  const by = (st: Stage) => specs.filter((s) => stageOf(S, s) === st);
  return (
    <section className="beds-wrap" aria-labelledby="beds-h">
      <div className="sechead">
        <h2 id="beds-h" className="h-sec">
          <Link className="hlink" to="/specs">
            Specs <span className="n">{specs.length}</span>
            <Icon name="chevron" size={14} />
          </Link>
        </h2>
        {S.can('write') && (
          <button type="button" className="btn plant-btn only-desktop" data-act="new-spec" onClick={() => setNewSpec(true)}>
            <GrowthIcon stage="seed" size={16} /> Plant a spec
          </button>
        )}
      </div>
      <div className="beds">
        {(['seed', 'sprout', 'bloom'] as Stage[]).map((st) => {
          const list = by(st);
          return (
            <section className="bed" data-stage={st} key={st}>
              <Link className="bed-head" to={`/specs?stage=${st}`} title={STAGE_TIP[st]}>
                <GrowthIcon stage={st} size={20} />
                <h3>{STAGE_NAME[st]}</h3>
                <span className="n">{list.length}</span>
                <Icon name="chevron" size={14} />
              </Link>
              {list.slice(0, BED).map((s) => (
                <Link key={s.id} className="plant" to={`/spec/${encodeURIComponent(s.id)}`} data-spec={s.id}>
                  <span className="t">{s.title || <span className="muted">Untitled spec</span>}</span>
                  <span className="m">
                    <span className="mono">{s.id}</span> · {st === 'bloom' ? `v${s.version}` : ago(touched(s))}
                  </span>
                </Link>
              ))}
              {!list.length && (
                <p className="quiet">
                  {st === 'seed' ? 'No seeds.' : st === 'sprout' ? 'Nothing waits for approval.' : 'Nothing in bloom yet.'}
                </p>
              )}
            </section>
          );
        })}
      </div>
      {S.can('write') && <Fab label="Plant a spec" act="new-spec" onClick={() => setNewSpec(true)} />}
      {newSpec && <NewSpecSheet onClose={() => setNewSpec(false)} />}
    </section>
  );
}

const today = () => new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });

/** Today: the one place to act. What waits for a person, one line about the agents, and every spec by stage. Works offline. */
export function TodayPage() {
  const S = useStore();
  // the report sheet lives here, not in its card: after a review the card leaves the stack, the sheet stays open
  const [report, setReport] = useState<string | null>(null);
  const cards = useCards(setReport);
  const synced = !!S.state.garden[S.state.teamId] && S.state.garden[S.state.teamId].rev >= 0;
  return (
    <Shell
      single
      master={
        <>
          <Bar title="Today" quiet />
          <div className="scroll">
            <div className="page today">
              <div className="kicker">{today()}</div>
              <p className="headline" id="headline">
                {headline(cards)}
              </p>
              <AgentLine />
              {!synced && <p className="note">Nothing loaded from the server yet – open the app once while online.</p>}
              <Notices />
              <Deck cards={cards} />
              <Answered />
              <Beds />
              {report && <ReportSheet specId={report} link onClose={() => setReport(null)} />}
            </div>
          </div>
        </>
      }
    />
  );
}

/** Everything that waits for a person, as one list (the stack on Today shows one card at a time). */
export function QueuePage() {
  const [report, setReport] = useState<string | null>(null);
  const cards = useCards(setReport);
  const [f, setF] = useState<'all' | 'questions' | 'approvals' | 'proposals' | 'outcomes' | 'writing'>('all');
  const kindOf = (c: Card) =>
    c.kind === 'approve' || c.kind === 'review'
      ? 'approvals'
      : c.kind === 'term' || c.kind === 'rule'
        ? 'proposals'
        : c.kind === 'outcome'
          ? 'outcomes'
          : c.kind === 'chat' || c.kind === 'suggestion'
            ? 'writing'
            : 'questions';
  const n = (k: string) => cards.filter((c) => k === 'all' || kindOf(c) === k).length;
  const shown = f !== 'all' && !n(f) ? 'all' : f;
  return (
    <Shell
      single
      active="queue"
      master={
        <>
          <Bar title="Needs you" />
          <div className="scroll">
            <div className="page">
              <Link className="btn subtle back-link" to="/">
                <Icon name="back" size={16} /> Today
              </Link>
              <div className="seg" role="group" aria-label="Show">
                {(['all', 'questions', 'approvals', 'proposals', 'writing', 'outcomes'] as const)
                  .filter((k) => (k !== 'outcomes' && k !== 'writing') || n(k) > 0)
                  .map((k) => (
                    <button key={k} type="button" className="filter" aria-pressed={shown === k} onClick={() => setF(k)}>
                      {k[0].toUpperCase() + k.slice(1)} {n(k)}
                    </button>
                  ))}
              </div>
              {!cards.length && <p className="quiet">Nothing waits for you.</p>}
              <div className="queue">
                {cards
                  .filter((c) => shown === 'all' || kindOf(c) === shown)
                  .map((c) => (
                    <div className="queue-item" key={c.key} data-kind={c.kind}>
                      {c.node}
                    </div>
                  ))}
              </div>
              <Answered />
              {report && <ReportSheet specId={report} link onClose={() => setReport(null)} />}
            </div>
          </div>
        </>
      }
    />
  );
}
