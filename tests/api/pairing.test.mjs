// Writing specs together with an agent: requests for help, suggestions instead of overwrites, the readiness check before
// "Let it bloom" (warns, or blocks where the team wants it), and live conversations started by either side.
//   node --test tests/api/pairing.test.mjs
import assert from 'node:assert/strict';
import { before, after, describe, test } from 'node:test';
import { useServer, makeUser, chain, mcpClient, call } from '../helpers.mjs';
import { splitSections, diffSections, applySection } from '../../shared/sections.js';
import { readiness } from '../../shared/readiness.js';

test('sections: a body splits into sections, changes are found and applied per section', () => {
  const a = 'Intro\n\n## GOAL\nOld goal\n\n## ACCEPTANCE CRITERIA\n- one\n\n```\n## not a heading\n```\n';
  assert.deepEqual(
    splitSections(a).map((s) => s.name),
    ['', 'GOAL', 'ACCEPTANCE CRITERIA'],
  );
  const b = 'Intro\n\n## GOAL\nNew goal\n\n## ACCEPTANCE CRITERIA\n- one\n\n```\n## not a heading\n```\n\n## OUTCOMES\n- 2 %\n';
  const d = diffSections(a, b);
  assert.equal(d[1].follows, 'ACCEPTANCE CRITERIA');
  assert.deepEqual(
    splitSections(applySection(a, 'OUTCOMES', '- 2 %', 'GOAL')).map((x) => x.name),
    ['', 'GOAL', 'OUTCOMES', 'ACCEPTANCE CRITERIA'],
  );
  assert.deepEqual(
    d.map((x) => [x.name, x.before, x.after]),
    [
      ['GOAL', 'Old goal', 'New goal'],
      ['OUTCOMES', null, '- 2 %'],
    ],
  );
  let c = applySection(a, 'GOAL', 'New goal');
  c = applySection(c, 'OUTCOMES', '- 2 %');
  assert.deepEqual(diffSections(c, b), []);
  assert.equal(applySection(c, 'OUTCOMES', null).includes('OUTCOMES'), false);
});

test('readiness: missing or vague criteria, missing outcomes and words to avoid warn; the rest is info', () => {
  const r = readiness({
    body: '## GOAL\nx\n\n## USER STORIES\n\n## ACCEPTANCE CRITERIA\n- Loads fast\n- Loads in under 200 ms\n- Shows the client list\n',
    avoidTerms: [{ term: 'Customer', avoid: ['client'] }],
    openBlocking: 1,
  });
  assert.equal(r.ready, false);
  assert.deepEqual(
    r.issues.map((i) => [i.level, i.code]),
    [
      ['warn', 'vague'],
      ['warn', 'no_outcomes'],
      ['warn', 'avoid_word'],
      ['info', 'empty_section'],
      ['warn', 'open_decisions'],
    ],
  );
  assert.match(r.issues[0].text, /AC1 .*“fast”/);
  const ok = readiness({ body: '## OUTCOMES\n- Conversion ≥ 2.5 %\n\n## ACCEPTANCE CRITERIA\n- Loads in under 200 ms\n' });
  assert.equal(ok.ready, true);
  assert.equal(readiness({ body: '## ACCEPTANCE CRITERIA\n- x\n', type: 'api' }).ready, true);
});

describe('writing specs together with an agent', () => {
  const ctx = useServer();
  const step = chain();
  const sid = 'SPEC-960';
  let admin, T1, ed, view, ag, ro, r, req, sg;
  const api = (c, method, path, body) => c.req(method, `/api/teams/${T1}${path}`, body);
  const json = async (name, args) => JSON.parse((await call(ag, name, args)).text);
  const fails = async (name, args) => {
    const x = await ag.callTool({ name, arguments: args });
    return x.isError ? x.content[0].text : null;
  };
  const draft = async (id = sid) => (await admin.sync()).data.items.find((i) => i.id === id);
  const BODY = '## GOAL\nFaster checkout\n\n## ACCEPTANCE CRITERIA\n- Checkout is fast\n';

  before(async () => {
    ({ admin, T1 } = ctx);
    ed = await makeUser(ctx, 'editor', 'pr');
    view = await makeUser(ctx, 'viewer', 'pr');
    const tok = (await ed.c.post('/api/me/tokens', { name: 'Pair agent', scopes: ['mcp:read', 'mcp:drafts', 'mcp:write'], teamId: T1 }))
      .data.token;
    const rtok = (await view.c.post('/api/me/tokens', { name: 'ro', scopes: ['mcp:read'], teamId: T1 })).data.token;
    ag = await mcpClient(ctx.base, tok);
    ro = await mcpClient(ctx.base, rtok);
  });
  after(async () => {
    await ag?.close();
    await ro?.close();
  });

  step('requests: editors ask an agent for help with a draft; viewers cannot; the agent finds it on its work list', async () => {
    await ed.c.push([{ id: sid, kind: 'spec', baseRev: 0, fields: { title: 'Checkout', body: BODY } }]);
    assert.equal((await api(view.c, 'POST', '/requests', { specId: sid, task: 'x' })).status, 403);
    assert.match((await api(ed.c, 'POST', '/requests', { specId: sid, task: ' ' })).data.error, /what the agent should do/);
    r = await api(ed.c, 'POST', '/requests', { specId: sid, task: 'Make the acceptance criteria checkable' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    req = r.data.request;
    assert.equal(req.kind, 'refine');
    const wl = await json('get_work_list');
    const e = wl.refine.find((x) => x.request_id === req.id);
    assert.equal(e.spec_id, sid);
    assert.equal(e.released_version, null);
    assert.match(wl.refine_note, /suggestion per section/);
    // a draft can be claimed while a request is open
    assert.ok((await json('claim_spec', { spec_id: sid })).until);
    assert.equal((await admin.sync()).data.garden.pairing.requests[0].id, req.id);
  });

  step('suggestions: by default an agent suggests – the draft stays as it is; type and links stay with people', async () => {
    const cur = await draft();
    const out = await json('update_draft_spec', {
      id: sid,
      base_rev: cur.rev,
      body: '## GOAL\nFaster checkout\n\n## OUTCOMES\n- Conversion ≥ 2.5 %\n\n## ACCEPTANCE CRITERIA\n- Checkout answers in under 300 ms\n',
      section_why: { 'ACCEPTANCE CRITERIA': '"fast" cannot be tested', OUTCOMES: 'nobody could tell the effect' },
      request_id: req.id,
    });
    assert.ok(out.suggestion);
    assert.deepEqual(
      out.sections.map((x) => [x.section, x.change]),
      [
        ['OUTCOMES', 'added'],
        ['ACCEPTANCE CRITERIA', 'changed'],
      ],
    );
    assert.equal((await draft()).rev, cur.rev, 'the draft is unchanged');
    assert.match((await fails('update_draft_spec', { id: sid, type: 'api', body: 'x' })) ?? '', /changed by people/);
    sg = (await api(ed.c, 'GET', `/suggestions?spec=${sid}`)).data.suggestions[0];
    assert.equal(sg.sections.find((x) => x.name === 'ACCEPTANCE CRITERIA').why, '"fast" cannot be tested');
  });

  step('suggestions: a person applies one section; a section they changed meanwhile is stale, the rest can be discarded', async () => {
    assert.equal((await api(view.c, 'POST', `/suggestions/${sg.id}/apply`, { sections: ['OUTCOMES'] })).status, 403);
    r = await api(ed.c, 'POST', `/suggestions/${sg.id}/apply`, { sections: ['OUTCOMES'] });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match((await draft()).body, /## GOAL\n\nFaster checkout\n\n## OUTCOMES\n\n- Conversion ≥ 2\.5 %\n\n## ACCEPTANCE/);
    assert.equal(r.data.suggestion.status, 'open');
    // the person rewrites the criteria themselves; the agent's version of that section no longer fits
    const cur = await draft();
    await ed.c.push([
      { id: sid, kind: 'spec', baseRev: cur.rev, fields: { body: cur.body.replace('Checkout is fast', 'Checkout is quick') } },
    ]);
    r = await api(ed.c, 'POST', `/suggestions/${sg.id}/apply`, {});
    assert.deepEqual(r.data.stale, ['ACCEPTANCE CRITERIA']);
    assert.match((await draft()).body, /Checkout is quick/);
    assert.equal(r.data.suggestion.status, 'done');
    const ls = await json('list_suggestions', { spec_id: sid, status: 'done' });
    assert.deepEqual(
      ls[0].sections.map((x) => x.state),
      ['applied', 'stale'],
    );
  });

  step('suggestions: a draft only the agent has written is its own; in "direct" teams agents write drafts', async () => {
    await json('create_draft_spec', { id: 'SPEC-961', title: 'Agent idea', body: '## GOAL\nx\n' });
    let out = await json('update_draft_spec', { id: 'SPEC-961', body: '## GOAL\ny\n' });
    assert.equal(out.suggestion, undefined);
    assert.match((await draft('SPEC-961')).body, /y/);
    assert.equal((await api(ed.c, 'PATCH', '', { agentEditMode: 'direct' })).status, 403);
    assert.equal((await api(admin, 'PATCH', '', { agentEditMode: 'sometimes' })).status, 400);
    assert.equal((await api(admin, 'PATCH', '', { agentEditMode: 'direct' })).data.team.agentEditMode, 'direct');
    const cur = await draft();
    out = await json('update_draft_spec', { id: sid, base_rev: cur.rev, body: cur.body + '\n## OUT OF SCOPE\n- Refunds\n' });
    assert.equal(out.suggestion, undefined);
    assert.match((await draft()).body, /Refunds/);
    await api(admin, 'PATCH', '', { agentEditMode: 'suggest' });
  });

  step('requests: the agent closes the request with a summary; requests also come from feedback and outcomes', async () => {
    assert.match((await fails('finish_request', { request_id: req.id, summary: ' ' })) ?? '', /./);
    const done = await json('finish_request', { request_id: req.id, summary: 'Criteria are measurable now; outcome added.' });
    assert.equal(done.status, 'done');
    assert.equal((await json('get_work_list')).refine, undefined);
    const fb = await json('add_feedback', { spec_id: sid, kind: 'gap', text: 'Nothing says what happens when payment fails.' });
    r = await api(ed.c, 'POST', '/requests', { specId: sid, feedbackId: fb.id });
    assert.equal(r.data.request.kind, 'feedback');
    assert.match(r.data.request.context, /payment fails/);
    assert.equal((await api(ed.c, 'POST', `/requests/${r.data.request.id}/withdraw`)).data.request.status, 'withdrawn');
  });

  step('readiness: it warns by default; where the team wants it, "Let it bloom" is refused while it warns', async () => {
    let rd = (await api(view.c, 'GET', `/readiness/${sid}`)).data.readiness;
    assert.equal(rd.blocking, false);
    assert.equal(rd.ready, false); // "Checkout is quick" is vague, the gap feedback is not a conflict
    assert.ok(rd.issues.some((i) => i.code === 'vague'));
    const tool = await json('check_readiness', { spec_id: sid });
    assert.equal(tool.ready, false);
    // conversations, suggestions and readiness are about drafts: a read-only token does not see them
    const roNames = (await ro.listTools()).tools.map((x) => x.name);
    assert.ok(!['check_readiness', 'read_chat', 'list_suggestions'].some((n) => roNames.includes(n)));
    assert.equal(JSON.parse((await call(ro, 'get_work_list')).text).refine, undefined);
    assert.equal((await api(ed.c, 'PATCH', '', { readinessBlock: true })).status, 403);
    assert.equal((await api(admin, 'PATCH', '', { readinessBlock: true })).data.team.readinessBlock, true);
    let cur = await draft();
    let res = await admin.push([{ id: sid, kind: 'spec', baseRev: cur.rev, approve: true, fields: {} }]);
    assert.equal(res[0].status, 'error');
    assert.match(res[0].message, /not ready to bloom.*hard to check/);
    cur = await draft();
    res = await admin.push([
      {
        id: sid,
        kind: 'spec',
        baseRev: cur.rev,
        approve: true,
        fields: { body: cur.body.replace('Checkout is quick', 'Checkout answers in under 300 ms') },
      },
    ]);
    assert.equal(res[0].status, 'applied', JSON.stringify(res[0]));
    assert.equal(res[0].item.version, 1);
    rd = (await api(view.c, 'GET', `/readiness/${sid}`)).data.readiness;
    assert.equal(rd.ready, true);
    await api(admin, 'PATCH', '', { readinessBlock: false });
  });

  step('chat: a person starts a conversation, a waiting agent gets the message live and answers', async () => {
    r = await api(ed.c, 'POST', '/chats', { specId: sid, topic: 'Refunds', text: 'Should refunds be in scope?' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const chat = r.data.chat;
    assert.equal(chat.waitingFor, 'agent');
    const wl = await json('get_work_list');
    assert.equal(wl.chats[0].chat_id, chat.id);
    assert.match(wl.chats[0].last_message.text, /refunds/);
    let msgs = await json('read_chat', { chat_id: chat.id });
    assert.equal(msgs.messages.length, 1);
    await json('send_chat_message', { chat_id: chat.id, text: 'Partial refunds only?' });
    // the agent waits; the person answers while it waits
    const t0 = Date.now();
    const waiting = json('read_chat', { chat_id: chat.id, after: 2, wait_seconds: 20 });
    setTimeout(() => api(ed.c, 'POST', `/chats/${chat.id}/messages`, { text: 'Yes, partial only.' }), 300);
    msgs = await waiting;
    assert.ok(Date.now() - t0 < 10_000, 'answered as soon as the person wrote');
    assert.deepEqual(
      msgs.messages.map((m) => [m.seq, m.from, m.text]),
      [[3, 'person', 'Yes, partial only.']],
    );
    const seen = (await api(view.c, 'GET', `/chats/${chat.id}?after=1`)).data;
    assert.deepEqual(
      seen.messages.map((m) => m.from),
      ['agent', 'person'],
    );
    assert.equal((await api(view.c, 'POST', `/chats/${chat.id}/messages`, { text: 'x' })).status, 403);
    assert.equal((await api(ed.c, 'POST', `/chats/${chat.id}/close`)).data.chat.status, 'closed');
    assert.match((await fails('send_chat_message', { chat_id: chat.id, text: 'still there?' })) ?? '', /closed/);
  });

  step('chat: an agent starts a conversation; it waits on Today for a person', async () => {
    const out = await json('start_chat', { spec_id: sid, topic: 'Currencies', message: 'Which currencies must checkout support?' });
    const g = (await admin.sync()).data.garden.pairing;
    const c = g.chats.find((x) => x.id === out.chat_id);
    assert.equal(c.startedBy, 'agent');
    assert.equal(c.waitingFor, 'person');
    assert.equal((await json('get_work_list')).chats, undefined, 'nothing for the agent until the person answers');
  });

  step('outcomes: a request from an outcome off target carries the measurements', async () => {
    await json('register_check', {
      spec_id: sid,
      name: 'metric: conversion',
      kind: 'metric',
      how: 'dashboard',
      expect: '>= 2.5 %',
      outcome: 'O1',
    });
    await json('report_check_result', { spec_id: sid, name: 'metric: conversion', status: 'fail', value: '2.1 %' });
    r = await api(ed.c, 'POST', '/requests', { specId: sid, checkName: 'metric: conversion', task: 'Suggest how the spec should change' });
    assert.equal(r.data.request.kind, 'outcome');
    assert.match(r.data.request.context, /O1 .*>= 2\.5 %.*fail 2\.1 %/);
  });
});
