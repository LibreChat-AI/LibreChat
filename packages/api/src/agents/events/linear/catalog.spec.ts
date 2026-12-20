import type { Occurrence, Outcome } from './catalog';
import type { Payload } from './fixtures.helper';
import {
  sessionPrompted,
  sessionCreated,
  commentCreated,
  PROMPT_CONTEXT,
  issueCreated,
  issueUpdated,
  agentSession,
  WORKSPACE,
  APP_USER,
  ACTIVITY,
  SESSION,
  COMMENT,
  MEMBER,
  CLIENT,
  ISSUE,
  TEAM,
} from './fixtures.helper';
import { LINEAR_EVENT_TYPES, catalog, normalize, own } from './catalog';
import { LIMITS } from '../catalog';

const HOME = 'https://linear.app/example/issue/ENG-123/fix-accessibility-on-checkout-page';

function one(payload: unknown, limits = LIMITS): Occurrence {
  const outcome = normalize(payload, limits);
  if (!outcome.ok) {
    throw new Error(`expected an event, got ${JSON.stringify(outcome.error)}`);
  }
  expect(outcome.value).toHaveLength(1);
  return outcome.value[0];
}

const fault = (outcome: Outcome) => (outcome.ok ? 'ok' : outcome.error);

describe('the Linear catalog', () => {
  it('lists the five accepted ids under Linear’s own type and action', () => {
    expect(LINEAR_EVENT_TYPES).toEqual([
      'linear.issue.create',
      'linear.issue.update',
      'linear.comment.create',
      'linear.agent_session.created',
      'linear.agent_session.prompted',
    ]);
    expect(catalog['linear.issue.update']).toEqual({
      provider: 'linear',
      event: 'Issue',
      action: 'update',
    });
    expect(catalog['linear.agent_session.prompted']).toEqual({
      provider: 'linear',
      event: 'AgentSessionEvent',
      action: 'prompted',
    });
  });

  it('reads a created issue', () => {
    expect(one(issueCreated())).toEqual({
      type: 'linear.issue.create',
      item: { provider: 'linear', kind: 'issue', id: ISSUE },
      key: expect.stringMatching(/^[0-9a-f]{64}$/),
      workspace: WORKSPACE,
      actor: { kind: 'user', id: MEMBER, name: 'Example Member', bot: false },
      occurredAt: Date.parse('2026-11-30T10:00:00.000Z'),
      identifier: 'ENG-123',
      title: 'Fix accessibility on checkout page',
      team: { id: TEAM, key: 'ENG', name: 'Engineering' },
      labels: ['bug', 'a11y'],
      state: 'In Progress',
      phase: 'started',
      url: HOME,
      text: 'Make it screen-reader friendly.',
    });
  });

  it('reads an updated issue: when it changed and which fields, never the old values', () => {
    const event = one(issueUpdated({ delegateId: APP_USER }));
    expect(event.type).toBe('linear.issue.update');
    expect(event.occurredAt).toBe(Date.parse('2026-11-30T11:30:00.000Z'));
    expect(event.changed).toEqual(['stateId', 'title', 'updatedAt']);
    expect(event.delegate).toBe(APP_USER);
    expect('text' in event).toBe(false);
    expect(JSON.stringify(event)).not.toContain('Old title');
  });

  it('reads a comment on an issue as an event about that issue', () => {
    expect(one(commentCreated())).toEqual({
      type: 'linear.comment.create',
      item: { provider: 'linear', kind: 'issue', id: ISSUE },
      key: expect.stringMatching(/^[0-9a-f]{64}$/),
      workspace: WORKSPACE,
      actor: { kind: 'user', id: MEMBER, name: 'Example Member', bot: false },
      occurredAt: Date.parse('2026-11-30T10:05:00.000Z'),
      identifier: 'ENG-123',
      title: 'Fix accessibility on checkout page',
      team: { id: TEAM, key: 'ENG', name: 'Engineering' },
      url: `${HOME}#comment-${COMMENT}`,
      text: 'Indeed, I think this is definitely an improvement over the previous version.',
      author: MEMBER,
    });
  });

  it('reads a new agent session with what was asked of the agent', () => {
    expect(one(sessionCreated())).toEqual({
      type: 'linear.agent_session.created',
      item: { provider: 'linear', kind: 'session', id: SESSION },
      key: expect.stringMatching(/^[0-9a-f]{64}$/),
      workspace: WORKSPACE,
      actor: { kind: 'user', id: MEMBER, name: 'Example Member', bot: false },
      occurredAt: Date.parse('2026-11-30T10:10:00.000Z'),
      app: APP_USER,
      issue: ISSUE,
      identifier: 'ENG-123',
      title: 'Fix accessibility on checkout page',
      team: { id: TEAM, key: 'ENG', name: 'Engineering' },
      url: `${HOME}#agent-session-${SESSION.slice(0, 8)}`,
      text: PROMPT_CONTEXT,
    });
  });

  it('reads a prompt typed into a session', () => {
    expect(one(sessionPrompted())).toEqual({
      type: 'linear.agent_session.prompted',
      item: { provider: 'linear', kind: 'session', id: SESSION },
      key: expect.stringMatching(/^[0-9a-f]{64}$/),
      workspace: WORKSPACE,
      actor: { kind: 'user', id: MEMBER, name: 'Example Member', bot: false },
      occurredAt: Date.parse('2026-11-30T10:20:00.000Z'),
      app: APP_USER,
      issue: ISSUE,
      identifier: 'ENG-123',
      title: 'Fix accessibility on checkout page',
      team: { id: TEAM, key: 'ENG', name: 'Engineering' },
      url: `${HOME}#agent-session-${SESSION.slice(0, 8)}`,
      text: 'Also cover the payment form, please.',
    });
  });

  it('copies nothing the readers do not name', () => {
    const text = JSON.stringify([
      one(issueCreated()),
      one(commentCreated()),
      one(sessionCreated()),
      one(sessionPrompted()),
    ]);
    for (const leaked of ['member@example.com', 'avatars', 'descriptionData', '#ededed', 'High']) {
      expect(text).not.toContain(leaked);
    }
  });
});

describe('what the Linear catalog does not list', () => {
  it('ignores a type it does not know, an action it does not list, and a comment off an issue', () => {
    expect(fault(normalize({ ...issueCreated(), type: 'Project' }))).toEqual({
      code: 'ignored',
      reason: 'event',
    });
    expect(fault(normalize({ ...issueCreated(), type: 'AppUserNotification' }))).toEqual({
      code: 'ignored',
      reason: 'event',
    });
    expect(fault(normalize({ ...issueCreated(), action: 'remove' }))).toEqual({
      code: 'ignored',
      reason: 'action',
    });
    expect(fault(normalize({ ...commentCreated(), action: 'update' }))).toEqual({
      code: 'ignored',
      reason: 'action',
    });
    expect(fault(normalize(commentCreated({ issueId: null, documentContentId: ISSUE })))).toEqual({
      code: 'ignored',
      reason: 'item',
    });
  });

  it('does not take a name from the prototype for a type or an action', () => {
    expect(fault(normalize({ ...issueCreated(), type: 'constructor' }))).toEqual({
      code: 'ignored',
      reason: 'event',
    });
    expect(fault(normalize({ ...issueCreated(), action: 'toString' }))).toEqual({
      code: 'ignored',
      reason: 'action',
    });
  });

  it('names the first field that does not read, and never its contents', () => {
    const cases: Array<[unknown, string]> = [
      [null, 'body'],
      [[], 'body'],
      [{ ...issueCreated(), type: 7 }, 'type'],
      [{ ...issueCreated(), action: null }, 'action'],
      [{ ...issueCreated(), data: 'secret text' }, 'data'],
      [issueCreated({}, { organizationId: 'workspace' }), 'organizationId'],
      [issueCreated({ id: 'ENG-123' }), 'data.id'],
      [issueCreated({ createdAt: 'yesterday' }), 'data.createdAt'],
      [issueCreated({ createdAt: '2026-11-30' }), 'data.createdAt'],
      [issueUpdated({ updatedAt: 1796040000000 }), 'data.updatedAt'],
      [issueUpdated({ delegateId: 'someone' }), 'data.delegateId'],
      [commentCreated({ issueId: 'ENG-123' }), 'data.issueId'],
      [commentCreated({ id: null }), 'data.id'],
      [commentCreated({ userId: 'nobody' }), 'data.userId'],
      [sessionCreated({}, { agentSession: 'x' }), 'agentSession'],
      [sessionCreated({ id: 'x' }), 'agentSession.id'],
      [sessionCreated({}, { appUserId: null }), 'appUserId'],
      [sessionCreated({ issueId: 'ENG-1' }), 'agentSession.issueId'],
      [sessionCreated({ createdAt: null }), 'agentSession.createdAt'],
      [sessionPrompted({}, { agentActivity: null }), 'agentActivity'],
      [sessionPrompted({ id: 'x' }), 'agentActivity.id'],
      [sessionPrompted({ user: null }), 'agentActivity.user'],
      [sessionPrompted({ createdAt: 'x' }), 'agentActivity.createdAt'],
    ];
    for (const [payload, field] of cases) {
      expect(fault(normalize(payload))).toEqual({ code: 'malformed', field });
    }
  });
});

describe('identity fields in a Linear event', () => {
  it('writes every id in lower case, however the payload spells it', () => {
    const event = one(
      commentCreated(
        { id: COMMENT.toUpperCase(), issueId: ISSUE.toUpperCase(), userId: MEMBER.toUpperCase() },
        {
          organizationId: WORKSPACE.toUpperCase(),
          actor: { id: MEMBER.toUpperCase(), type: 'user' },
        },
      ),
    );
    expect(event.item.id).toBe(ISSUE);
    expect(event.workspace).toBe(WORKSPACE);
    expect(event.author).toBe(MEMBER);
    expect(event.actor.id).toBe(MEMBER);
    expect(event.key).toBe(one(commentCreated()).key);
  });

  it('keeps a session with no issue, such as one started from a document', () => {
    const event = one(sessionCreated({ issueId: null, issue: null }));
    expect(event.item).toEqual({ provider: 'linear', kind: 'session', id: SESSION });
    expect('issue' in event).toBe(false);
    expect('title' in event).toBe(false);
  });

  it('tells two kinds of event apart even under one id', () => {
    expect(one(commentCreated({ id: ISSUE })).key).not.toBe(one(issueCreated()).key);
  });

  it('tells two prompts in one session apart by the activity', () => {
    const first = one(sessionPrompted());
    const second = one(sessionPrompted({ id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }));
    expect(second.key).not.toBe(first.key);
    expect(one(sessionCreated()).key).not.toBe(first.key);
  });

  it('falls back to the team id alone when the team is not spelled out', () => {
    expect(one(issueCreated({ team: null })).team).toEqual({ id: TEAM });
    expect('team' in one(issueCreated({ team: null, teamId: 'x' }))).toBe(false);
  });
});

describe('who caused a Linear event', () => {
  const by = (actor: Payload | null) => one(issueCreated({}, { actor })).actor;

  it('counts only a workspace user as a person', () => {
    expect(by({ id: MEMBER, type: 'user', name: 'Example Member' })).toEqual({
      kind: 'user',
      id: MEMBER,
      name: 'Example Member',
      bot: false,
    });
    expect(by({ id: MEMBER, type: 'User' }).bot).toBe(false);
  });

  it('counts an application, an integration, an outsider and an unknown kind as bots', () => {
    expect(by({ id: CLIENT, type: 'oauthClient', name: 'Another App' })).toEqual({
      kind: 'app',
      id: CLIENT,
      name: 'Another App',
      bot: true,
    });
    expect(by({ id: CLIENT, type: 'OauthClient' }).kind).toBe('app');
    expect(by({ id: CLIENT, type: 'app' }).kind).toBe('app');
    expect(by({ id: CLIENT, type: 'integration', service: 'slack' })).toEqual({
      kind: 'integration',
      id: CLIENT,
      bot: true,
    });
    expect(by({ id: CLIENT, type: 'externalUser', name: 'A Customer' }).kind).toBe('external');
    expect(by({ id: CLIENT, type: 'something-new' })).toEqual({
      kind: 'other',
      id: CLIENT,
      bot: true,
    });
    expect(by({ id: CLIENT }).kind).toBe('other');
  });

  it('reads a deleted actor as nobody, and nobody as a bot', () => {
    expect(by(null)).toEqual({ kind: 'none', bot: true });
  });

  it('counts a user as a bot when Linear marks the entity as a bot’s', () => {
    expect(one(issueCreated({ botActor: '{"type":"workflow"}' })).actor.bot).toBe(true);
    expect(one(commentCreated({ botActor: '{"type":"agent"}' })).actor.bot).toBe(true);
  });

  it('drops an id that is not Linear’s and cleans the name', () => {
    expect(by({ id: 'me', type: 'user', name: ' Example\n# Member ' })).toEqual({
      kind: 'user',
      name: 'Example # Member',
      bot: false,
    });
  });

  it('reads a session’s responsible person, and nobody when an automation started it', () => {
    expect(one(sessionCreated()).actor).toEqual({
      kind: 'user',
      id: MEMBER,
      name: 'Example Member',
      bot: false,
    });
    expect(one(sessionCreated({ creator: null, creatorId: null })).actor).toEqual({
      kind: 'none',
      bot: true,
    });
    expect(one(sessionCreated({ creator: { id: 'me', name: 'Someone' } })).actor).toEqual({
      kind: 'none',
      bot: true,
    });
  });
});

describe('the app’s own activity', () => {
  const app = { user: APP_USER, client: CLIENT };

  it('is the app user or the OAuth client acting, or a comment written as the app user', () => {
    const asUser = one(commentCreated({}, { actor: { id: APP_USER, type: 'user' } }));
    const asClient = one(issueUpdated({}, { actor: { id: CLIENT, type: 'oauthClient' } }));
    const written = one(commentCreated({ userId: APP_USER }));
    expect(own(asUser, app)).toBe(true);
    expect(own(asClient, app)).toBe(true);
    expect(own(written, app)).toBe(true);
    expect(own(asUser, { user: APP_USER.toUpperCase() })).toBe(true);
  });

  it('is not a person’s comment, a prompt, or anything when the app’s ids are unknown', () => {
    expect(own(one(commentCreated()), app)).toBe(false);
    expect(own(one(sessionPrompted()), app)).toBe(false);
    expect(own(one(sessionCreated()), app)).toBe(false);
    const asUser = one(commentCreated({}, { actor: { id: APP_USER, type: 'user' } }));
    expect(own(asUser, {})).toBe(false);
    expect(own(asUser, { user: '', client: '' })).toBe(false);
    expect(own(one(issueCreated({}, { actor: null })), app)).toBe(false);
  });

  it('does not take a comment written as the client id for the app user’s', () => {
    expect(own(one(commentCreated({ userId: CLIENT })), { client: CLIENT })).toBe(false);
  });
});

describe('outsider text in a Linear event', () => {
  it('cuts text to the deployment’s bound', () => {
    const long = 'word '.repeat(2000);
    const limits = { ...LIMITS, excerpt: 120, linearSessionPrompt: 200 };
    for (const [event, max] of [
      [one(issueCreated({ description: long }), limits), limits.excerpt],
      [one(commentCreated({ body: long }), limits), limits.excerpt],
      [
        one(sessionCreated({ issue: null, comment: null }, { promptContext: long }), limits),
        limits.linearSessionPrompt,
      ],
      [
        one(sessionPrompted({ content: { type: 'prompt', body: long } }), limits),
        limits.linearSessionPrompt,
      ],
    ] as const) {
      expect(event.text?.length).toBeLessThanOrEqual(max);
      expect(event.text?.endsWith('…')).toBe(true);
    }
  });

  it('keeps a long session prompt without enlarging ordinary comment excerpts', () => {
    const body = `${'Background. '.repeat(220)}Run the accessibility checks.`;
    expect(one(sessionCreated({}, { promptContext: body })).text).toBe(body);
    expect(one(sessionPrompted({ content: { type: 'prompt', body } })).text).toBe(body);
    expect(one(commentCreated({ body })).text).not.toContain('Run the accessibility checks.');
  });

  it('keeps the delegated issue description when assembled context is too long', () => {
    const context = 'Background. '.repeat(1000);
    expect(one(sessionCreated({ comment: null }, { promptContext: context })).text).toBe(
      'Make it screen-reader friendly.',
    );
  });

  it('removes Linear’s credential shapes and the shared ones', () => {
    const body =
      'key lin_api_AbCdEfGhIjKlMnOpQrStUvWx01234567 and lin_oauth_0123456789abcdef0123456789abcdef ' +
      'also ghp_0123456789abcdefghijABCDEFGHIJ0123 and https://user:pass@linear.app/x';
    const text = one(commentCreated({ body })).text ?? '';
    expect(text).not.toMatch(/lin_api_|lin_oauth_|ghp_|user:pass/);
    expect(text).toContain('[redacted]');
    expect(one(issueCreated({ title: 'Rotate lin_wh_0123456789abcdefABCDEF now' })).title).toBe(
      'Rotate [redacted] now',
    );
  });

  it('leaves text that only looks a little like a credential', () => {
    expect(one(commentCreated({ body: 'the lin_api_ prefix and linear_app_name stay' })).text).toBe(
      'the lin_api_ prefix and linear_app_name stay',
    );
  });

  it('removes control characters and keeps a title on one line', () => {
    const event = one(issueCreated({ title: 'A‮title\n## heading', description: 'a\u0000b\r\nc' }));
    expect(event.title).toBe('Atitle ## heading');
    expect(event.text).toBe('ab\nc');
  });

  it('drops text that is not text, is empty, or is too long to scan', () => {
    expect('text' in one(issueCreated({ description: null }))).toBe(false);
    expect('text' in one(commentCreated({ body: '   ' }))).toBe(false);
    expect('text' in one(commentCreated({ body: 'x'.repeat(131_073) }))).toBe(false);
    expect('text' in one(sessionPrompted({ content: 'stop' }))).toBe(false);
  });

  it('asks with the thread comment, then the description, when Linear sends no prompt context', () => {
    expect(one(sessionCreated({}, { promptContext: null })).text).toBe(
      '@agent Please implement this',
    );
    expect(one(sessionCreated({ comment: null }, { promptContext: null })).text).toBe(
      'Make it screen-reader friendly.',
    );
    const bare = agentSession({ comment: null, issue: null, issueId: null });
    expect('text' in one(sessionCreated(bare, { promptContext: null }))).toBe(false);
  });

  it('marks a request to stop, with or without words', () => {
    expect(one(sessionPrompted({ signal: 'stop' })).stop).toBe(true);
    expect(one(sessionPrompted({ signal: 'stop', content: { type: 'prompt' } }))).toMatchObject({
      stop: true,
      key: one(sessionPrompted()).key,
    });
    expect('stop' in one(sessionPrompted())).toBe(false);
    expect('stop' in one(sessionPrompted({ signal: 'select' }))).toBe(false);
    expect(ACTIVITY).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('names a filter compares in a Linear event', () => {
  it('keeps labels exactly, once each, and leaves out one it would have to change', () => {
    const labels = [
      { name: 'bug' },
      { name: 'bug' },
      { name: ' padded ' },
      { name: 'x'.repeat(101) },
      { name: 'two\nlines' },
      { name: 7 },
      'bare',
      { name: 'good first issue' },
    ];
    expect(one(issueCreated({ labels })).labels).toEqual(['bug', 'good first issue']);
    expect(one(issueCreated({ labels: [] })).labels).toEqual([]);
    expect('labels' in one(issueCreated({ labels: null }))).toBe(false);
  });

  it('keeps at most a hundred labels', () => {
    const labels = Array.from({ length: 150 }, (_, index) => ({ name: `label-${index}` }));
    expect(one(issueCreated({ labels })).labels).toHaveLength(100);
  });

  it('keeps a state name exactly and its kind as a word, or neither', () => {
    const state = (value: Payload | null) => one(issueCreated({ state: value }));
    expect(state({ name: 'In Review', type: 'Started' })).toMatchObject({
      state: 'In Review',
      phase: 'started',
    });
    expect('state' in state({ name: ' In Review', type: 'not a word' })).toBe(false);
    expect('phase' in state({ name: ' In Review', type: 'not a word' })).toBe(false);
    expect('state' in state(null)).toBe(false);
  });

  it('keeps an identifier and a team key only in the shapes Linear writes', () => {
    expect('identifier' in one(issueCreated({ identifier: 'ENG 123' }))).toBe(false);
    expect('identifier' in one(issueCreated({ identifier: '../ENG-1' }))).toBe(false);
    expect(
      one(issueCreated({ team: { id: TEAM, key: 'E N G', name: 'Engineering' } })).team,
    ).toEqual({
      id: TEAM,
      name: 'Engineering',
    });
    expect(
      one(issueCreated({ team: { id: TEAM, key: 'ENG', name: ' Engineering' } })).team,
    ).toEqual({ id: TEAM, key: 'ENG' });
  });

  it('lists at most 32 changed fields, names only', () => {
    const updatedFrom: Payload = { 'not a field': 1, __proto__x: 2 };
    for (let index = 0; index < 40; index += 1) {
      updatedFrom[`field${String.fromCharCode(97 + (index % 26))}${index > 25 ? 'x' : ''}`] = 'old';
    }
    const changed = one(issueUpdated({}, { updatedFrom })).changed ?? [];
    expect(changed).toHaveLength(32);
    expect(changed.every((name) => /^[A-Za-z]+$/.test(name))).toBe(true);
    expect('changed' in one(issueUpdated({}, { updatedFrom: null }))).toBe(false);
  });
});

describe('links in a Linear event', () => {
  it('keeps only an https page on Linear’s host, without its query', () => {
    const url = (value: unknown) => one(issueCreated({ url: value as string }, { url: null })).url;
    expect(url('https://linear.app/example/issue/ENG-123/x?token=abc#comment-1')).toBe(
      'https://linear.app/example/issue/ENG-123/x#comment-1',
    );
    expect(url('http://linear.app/example/issue/ENG-123')).toBeUndefined();
    expect(url('https://linear.app.example.com/issue/ENG-123')).toBeUndefined();
    expect(url('https://user:pass@linear.app/example')).toBeUndefined();
    expect(url('javascript:alert(1)')).toBeUndefined();
    expect(url(42)).toBeUndefined();
  });

  it('falls back to the envelope’s link when the issue carries none', () => {
    expect(one(issueCreated({ url: null }, { url: `${HOME}?x=1` })).url).toBe(HOME);
    expect('url' in one(issueCreated({ url: null }, { url: null }))).toBe(false);
  });
});
