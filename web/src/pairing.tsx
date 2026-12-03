// Writing specs together with an agent: ask an agent for help, apply its suggestions section by section, see whether a spec is
// ready to bloom, and talk with an agent live. Requests, suggestions and conversations need a connection; what the server
// knows is kept on the device (garden) so the editor and Today show them offline, too.
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { readiness } from '@shared/readiness.js';
import { Sheet } from './dialogs';
import { avoidList } from './glossaryLib';
import type { Item } from './store/types';
import { Icon, ago, toast, useStore } from './ui';

type Store = ReturnType<typeof useStore>;
const offline = (e: any) => (e instanceof TypeError ? 'This needs a connection to the server.' : e.message);

/** The readiness check of a spec draft, computed on the device from what it holds (the server checks the same before it blooms). */
export function specReadiness(S: Store, item: Item) {
  const fb = S.specFeedback(item.id).filter((f: any) => f.status === 'open');
  return readiness({
    body: item.body,
    type: item.specType,
    avoidTerms: avoidList(S),
    openBlocking: fb.filter((f: any) => f.kind === 'decision' && f.blocking).length,
    openConflicts: fb.filter((f: any) => f.kind === 'conflict').length,
    openSuggestions: S.openSuggestions(item.id).length,
  });
}

/** What the readiness check says, as a short list. compact = only the count and the warnings. */
export function Readiness({ item, compact }: { item: Item; compact?: boolean }) {
  const S = useStore();
  const r = specReadiness(S, item);
  const block = !!S.team()?.readinessBlock;
  if (compact && r.ready) return null;
  return (
    <section className={`readiness ${r.ready ? 'ok' : 'warn'}`} id="readiness" data-ready={r.ready ? 'yes' : 'no'}>
      <div className="sect-title">
        <span>Ready to bloom?</span>
        <small>
          {r.ready
            ? 'agents can build it without asking'
            : `${r.warnings} warning${r.warnings === 1 ? '' : 's'}${block ? ' – this team lets it bloom only without warnings' : ''}`}
        </small>
      </div>
      {(compact ? r.issues.filter((i) => i.level === 'warn') : r.issues).length > 0 && (
        <ul className="rd-list">
          {(compact ? r.issues.filter((i) => i.level === 'warn') : r.issues).map((i, n) => (
            <li key={n} data-code={i.code} data-level={i.level}>
              <span className={`chip ${i.level === 'warn' ? 'warn' : ''}`}>{i.level === 'warn' ? 'Warning' : 'Note'}</span>
              <span>{i.text}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Ask an agent to work on a spec: refine the draft, review it, or act on one feedback entry or an outcome off target. */
export function AskAgentSheet({
  specId,
  feedback,
  checkName,
  onClose,
}: {
  specId: string;
  feedback?: any;
  checkName?: string;
  onClose: () => void;
}) {
  const S = useStore();
  const [kind, setKind] = useState<'refine' | 'review'>('refine');
  const [task, setTask] = useState(
    feedback
      ? 'Change the draft so this feedback is resolved.'
      : checkName
        ? 'Suggest how the spec should change so it reaches its outcome.'
        : '',
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const send = async () => {
    setBusy(true);
    setErr('');
    try {
      await S.askAgent({ specId, task: task.trim(), kind: feedback || checkName ? undefined : kind, feedbackId: feedback?.id, checkName });
      toast(
        S.team()?.agentEditMode === 'direct'
          ? 'Asked – the agent changes the draft'
          : 'Asked – the agent suggests changes for you to apply',
      );
      onClose();
    } catch (e: any) {
      setErr(offline(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet onClose={onClose}>
      <h2>Ask an agent about {specId}</h2>
      {feedback ? (
        <p className="muted">About the feedback: “{String(feedback.text).slice(0, 200)}”</p>
      ) : checkName ? (
        <p className="muted">The agent gets the measurements of the outcome check “{checkName}”.</p>
      ) : (
        <div className="seg" role="group" aria-label="What the agent does">
          <button type="button" className="filter" aria-pressed={kind === 'refine'} data-kind="refine" onClick={() => setKind('refine')}>
            Improve the draft
          </button>
          <button type="button" className="filter" aria-pressed={kind === 'review'} data-kind="review" onClick={() => setKind('review')}>
            Review only
          </button>
        </div>
      )}
      <label className="sr" htmlFor="ask-task">
        What the agent should do
      </label>
      <textarea
        id="ask-task"
        className="field"
        rows={3}
        maxLength={2000}
        placeholder={
          kind === 'review' ? 'What to look at (optional)' : 'What should the agent do? e.g. “Make the acceptance criteria checkable”'
        }
        value={task}
        onChange={(e) => setTask(e.target.value)}
      />
      <p className="muted">
        {kind === 'review' && !feedback && !checkName
          ? 'The agent leaves the draft as it is and answers with feedback and questions.'
          : S.team()?.agentEditMode === 'direct'
            ? 'In this team agents change drafts directly.'
            : 'The agent suggests changes; you apply or discard them section by section.'}
      </p>
      {err && (
        <p className="note bad" role="alert">
          {err}
        </p>
      )}
      <div className="btns">
        <button
          type="button"
          className="btn primary"
          data-act="ask-send"
          disabled={busy || (!task.trim() && kind !== 'review' && !feedback)}
          onClick={send}
        >
          Ask
        </button>
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Sheet>
  );
}

/** One suggestion of an agent: per section what changes and why; apply or discard each, or all at once. */
function SuggestionCard({ sg }: { sg: any }) {
  const S = useStore();
  const [busy, setBusy] = useState(false);
  const act = async (verdict: 'apply' | 'discard', sections?: string[]) => {
    setBusy(true);
    try {
      const r = await S.decideSuggestion(sg.id, verdict, sections);
      if (r.stale.length) toast(`Not applied – you changed ${r.stale.join(', ')} since the agent read it`);
      else toast(verdict === 'apply' ? 'Applied to the draft' : 'Discarded');
    } catch (e: any) {
      toast(offline(e));
    } finally {
      setBusy(false);
    }
  };
  const open = sg.sections.filter((x: any) => x.state === 'open');
  return (
    <article className="sg" data-suggestion={sg.id}>
      <div className="sg-head">
        <span className="who agent">
          <Icon name="agent" size={13} />
        </span>
        <span className="grow">
          <b>{sg.via ?? sg.author ?? 'An agent'}</b> suggests {open.length + (sg.title ? 1 : 0)} change
          {open.length + (sg.title ? 1 : 0) === 1 ? '' : 's'} · {ago(Date.parse(sg.createdAt))}
          {sg.why ? <small>{sg.why}</small> : null}
        </span>
        <button type="button" className="btn small primary" data-act="sg-apply-all" disabled={busy} onClick={() => act('apply')}>
          Apply all
        </button>
        <button type="button" className="btn small" data-act="sg-discard-all" disabled={busy} onClick={() => act('discard')}>
          Discard
        </button>
      </div>
      {sg.title && (
        <div className="sg-sec" data-section="#title">
          <div className="sg-name">
            Title
            <button type="button" className="btn small" disabled={busy} onClick={() => act('apply', ['#title'])}>
              Apply
            </button>
          </div>
          <ins className="sg-after">{sg.title}</ins>
        </div>
      )}
      {sg.sections.map((x: any) => (
        <div className="sg-sec" key={x.name} data-section={x.name} data-state={x.state}>
          <div className="sg-name">
            <span>
              {x.name ? `## ${x.name}` : 'Intro'}{' '}
              <span className="chip">
                {x.before === null ? 'new' : x.after === null ? 'removed' : x.state === 'open' ? 'changed' : x.state}
              </span>
            </span>
            {x.state === 'open' && (
              <span className="btns">
                <button type="button" className="btn small" data-act="sg-apply" disabled={busy} onClick={() => act('apply', [x.name])}>
                  Apply
                </button>
                <button type="button" className="btn small" data-act="sg-discard" disabled={busy} onClick={() => act('discard', [x.name])}>
                  Discard
                </button>
              </span>
            )}
          </div>
          {x.why && <p className="sg-why">{x.why}</p>}
          {x.state === 'open' && (
            <div className="sg-diff">
              {x.before !== null && <del className="sg-before">{x.before || '(empty)'}</del>}
              {x.after !== null && <ins className="sg-after">{x.after || '(empty)'}</ins>}
            </div>
          )}
        </div>
      ))}
    </article>
  );
}

/**
 * Above the content of a spec: suggestions of agents to apply, requests that are open, conversations, and – for drafts and
 * unreleased changes – whether it is ready to bloom. Also the place where "Ask an agent" and "Talk with an agent" live.
 */
export function PairingStrip({ item }: { item: Item }) {
  const S = useStore();
  const [params, setParams] = useSearchParams();
  const [ask, setAsk] = useState(false);
  const chatId = params.get('chat');
  const setChat = (id: string | null) => {
    const p = new URLSearchParams(params);
    if (id) p.set('chat', id);
    else p.delete('chat');
    setParams(p, { replace: true });
  };
  const suggestions = S.openSuggestions(item.id);
  const requests = S.openRequests(item.id);
  const chats = S.openChats(item.id);
  const write = S.can('write');
  const unreleased = item.status !== 'approved' || S.hasUnreleased(item);
  return (
    <div className="pairing" id="pairing">
      {(requests.length > 0 || chats.length > 0 || write) && (
        <div className="pairing-bar">
          {requests.map((r) => (
            <span key={r.id} className="chip agent" data-request={r.id} title={r.task}>
              Asked {r.kind === 'review' ? 'for a review' : 'for help'} · {ago(Date.parse(r.createdAt))}
              {write && (
                <button
                  type="button"
                  className="chip-x"
                  aria-label="Withdraw the request"
                  onClick={() => S.withdrawRequest(r.id).catch((e) => toast(offline(e)))}
                >
                  ×
                </button>
              )}
            </span>
          ))}
          {chats.map((c) => (
            <button
              key={c.id}
              type="button"
              className={`chip ${c.waitingFor === 'person' ? 'warn' : ''}`}
              data-chat={c.id}
              onClick={() => setChat(c.id)}
            >
              {c.waitingFor === 'person' ? 'Your turn: ' : ''}
              {c.topic}
            </button>
          ))}
          <span className="grow" />
          {write && (
            <>
              <button type="button" className="btn small" data-act="ask-agent" onClick={() => setAsk(true)}>
                <Icon name="agent" size={14} /> Ask an agent
              </button>
              <button
                type="button"
                className="btn small"
                data-act="talk-agent"
                onClick={async () => {
                  try {
                    const c = await S.startChat({ specId: item.id });
                    setChat(c.id);
                  } catch (e: any) {
                    toast(offline(e));
                  }
                }}
              >
                Talk with an agent
              </button>
            </>
          )}
        </div>
      )}
      {suggestions.map((sg) => (write ? <SuggestionCard key={sg.id} sg={sg} /> : null))}
      {unreleased && <Readiness item={item} compact />}
      {ask && <AskAgentSheet specId={item.id} onClose={() => setAsk(false)} />}
      {chatId && <ChatSheet threadId={chatId} onClose={() => setChat(null)} />}
    </div>
  );
}

/** A live conversation with an agent: the messages, refreshed every two seconds while it is open, and a field to answer. */
export function ChatSheet({ threadId, onClose }: { threadId: string; onClose: () => void }) {
  const S = useStore();
  const [thread, setThread] = useState<any>(null);
  const [msgs, setMsgs] = useState<any[]>([]);
  const [text, setText] = useState('');
  const [err, setErr] = useState('');
  const last = useRef(0);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let on = true;
    const load = async () => {
      try {
        const r = await S.readChat(threadId, last.current);
        if (!on) return;
        setThread(r.thread);
        if (r.messages.length) {
          last.current = r.messages[r.messages.length - 1].seq;
          setMsgs((m) => [...m, ...r.messages]);
        }
        setErr('');
      } catch (e: any) {
        if (on) setErr(offline(e));
      }
    };
    load();
    const t = setInterval(load, 2000);
    return () => {
      on = false;
      clearInterval(t);
    };
  }, [threadId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [msgs.length]);
  const send = async () => {
    const t = text.trim();
    if (!t) return;
    setText('');
    try {
      const r = await S.sendChat(threadId, t);
      if (r.message.seq > last.current) {
        last.current = r.message.seq;
        setMsgs((m) => [...m, r.message]);
      }
    } catch (e: any) {
      setText(t);
      setErr(offline(e));
    }
  };
  const open = thread?.status === 'open';
  const agentTyping = open && msgs.length > 0 && msgs[msgs.length - 1].from === 'person';
  return (
    <Sheet onClose={onClose} wide>
      <h2>{thread?.topic ?? 'Conversation'}</h2>
      <p className="muted">
        {thread ? (
          <>
            About <span className="mono">{thread.specId}</span> ·{' '}
            {thread.kind === 'interview' ? 'an interview to write the spec' : 'with an agent'}
            {thread.status !== 'open' ? ' · closed' : ''}
          </>
        ) : (
          'Loading…'
        )}
      </p>
      <div className="chat" ref={list} id="chat-log" aria-live="polite">
        {msgs.map((m) => (
          <div key={m.seq} className={`chat-msg ${m.from}`} data-from={m.from}>
            <small>
              {m.from === 'agent' ? (m.author ?? 'Agent') : (m.author ?? 'Someone')} · {ago(Date.parse(m.at))}
            </small>
            <p>{m.text}</p>
          </div>
        ))}
        {!msgs.length && thread && (
          <p className="quiet">No messages yet. Say what you want to work on – an agent joins when it is started.</p>
        )}
        {agentTyping && <p className="quiet chat-wait">Waiting for the agent…</p>}
      </div>
      {err && (
        <p className="note bad" role="alert">
          {err}
        </p>
      )}
      {open && S.can('write') && (
        <form
          className="chat-form"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          <label className="sr" htmlFor="chat-text">
            Message
          </label>
          <textarea
            id="chat-text"
            className="field"
            rows={2}
            maxLength={4000}
            value={text}
            placeholder="Write a message"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
          />
          <div className="btns">
            <button type="submit" className="btn primary" data-act="chat-send" disabled={!text.trim()}>
              Send
            </button>
            <button
              type="button"
              className="btn"
              data-act="chat-close"
              onClick={async () => {
                try {
                  await S.closeChat(threadId);
                  onClose();
                } catch (e: any) {
                  setErr(offline(e));
                }
              }}
            >
              End conversation
            </button>
          </div>
        </form>
      )}
    </Sheet>
  );
}
