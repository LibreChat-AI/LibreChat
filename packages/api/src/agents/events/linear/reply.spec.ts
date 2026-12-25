import type { PullRequestFetch } from '~/pulls/shared';
import type { Occurrence } from '../occurrence';
import type { Credentials } from '../provider';
import { ACKNOWLEDGED, openLinear } from './source';
import { awaitsReply } from '../reply';
import { stableUuid } from '../post';

const WORKSPACE = 'dc844923-f9a4-40a3-825c-dea7747e57d6';
const binding = { provider: 'linear', installation: WORKSPACE, id: 'conn_original' } as const;
const SESSION = '8c2f7d7e-1a4b-4d6f-9c33-5e1b0a7f4d90';
const ISSUE = '5a6b7c8d-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
/** Text Linear sends back that must never reach a caller. */
const MARKER = 'marker-77e1c5';

type Sent = { query: string; variables: Record<string, unknown>; auth: string };

/** Linear's API as the source sees it; `answer` is asked for each GraphQL request. */
function linear(answer: (sent: Sent) => Response) {
  const sent: Sent[] = [];
  const fetch: PullRequestFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Omit<Sent, 'auth'>;
    const request = { ...body, auth: new Headers(init?.headers).get('authorization') ?? '' };
    sent.push(request);
    return answer(request);
  };
  const credentials = {
    credentials: async () => ({
      access: 'lin_oauth_access',
      refresh: 'lin_oauth_refresh',
      user: 'aaaaaaaa-1111-4222-8333-444444444444',
      expiresAt: new Date(NOW + 86_400_000),
    }),
    recovering: async () => null,
  } as unknown as Credentials;
  const source = openLinear(
    {
      secret: 'secret',
      toleranceMs: 60_000,
      timeoutMs: 10_000,
      paused: 100,
      accessTtlMs: 0,
      client: {
        id: 'client-1',
        secret: 'client-secret',
        redirect: 'https://x/events/connect/linear',
      },
    },
    { fetch, credentials, now: () => NOW },
  );
  return { source, sent };
}

const activity = () =>
  Response.json({
    data: { agentActivityCreate: { success: true, agentActivity: { id: SESSION } } },
  });
const commented = () =>
  Response.json({ data: { commentCreate: { success: true, comment: { id: ISSUE } } } });

const session = (): Occurrence => ({
  type: 'linear.agent_session.created',
  item: { provider: 'linear', kind: 'session', id: SESSION },
  occurredAt: NOW,
});

describe('the Linear source posting a reply', () => {
  it("answers a session with the run's response, named by the run so a resend is the same", async () => {
    const { source, sent } = linear(activity);
    const target = { item: `linear:session:${SESSION}` };
    expect(awaitsReply(binding, target)).toBe(true);
    await expect(source.reply?.post(binding, target, 'Done.', 'run-1', 'answer')).resolves.toEqual({
      ok: true,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].auth).toBe('Bearer lin_oauth_access');
    expect(sent[0].variables).toEqual({
      input: {
        agentSessionId: SESSION,
        content: { type: 'response', body: 'Done.' },
        id: stableUuid('run-1', 'linear:response'),
      },
    });
  });

  it('tells a session its run did not finish, with an error activity', async () => {
    const { source, sent } = linear(activity);
    await source.reply?.post(
      binding,
      { item: `linear:session:${SESSION}` },
      'No.',
      'run-1',
      'error',
    );
    expect(sent[0].variables).toMatchObject({ input: { content: { type: 'error', body: 'No.' } } });
  });

  it('comments on an issue, and posts nothing to an issue for a run that failed', async () => {
    const { source, sent } = linear(commented);
    const target = { item: `linear:issue:${ISSUE}` };
    expect(awaitsReply(binding, target)).toBe(false);
    await expect(source.reply?.post(binding, target, 'Done.', 'run-2', 'answer')).resolves.toEqual({
      ok: true,
    });
    expect(sent[0].variables).toEqual({
      input: { issueId: ISSUE, body: 'Done.', id: stableUuid('run-2', 'linear:comment') },
    });
    await expect(source.reply?.post(binding, target, 'x', 'run-2', 'error')).resolves.toEqual({
      ok: false,
      code: 'invalid',
    });
    expect(sent).toHaveLength(1);
  });

  it("reads Linear's refusals by code, never by its words", async () => {
    const refusal =
      (code: string, status = 200) =>
      () =>
        Response.json({ errors: [{ message: MARKER, extensions: { code } }] }, { status });
    for (const [answer, code] of [
      [refusal('FORBIDDEN', 403), 'forbidden'],
      [refusal('AUTHENTICATION_ERROR', 401), 'credential'],
      [refusal('RATELIMITED', 429), 'limited'],
      [() => Response.json({ message: MARKER }, { status: 502 }), 'unavailable'],
    ] as const) {
      const { source } = linear(answer);
      const posted = await source.reply?.post(
        binding,
        { item: `linear:session:${SESSION}` },
        'x',
        'run-3',
        'answer',
      );
      expect(posted).toEqual({ ok: false, code });
      expect(JSON.stringify(posted)).not.toContain(MARKER);
    }
  });

  it('asks nothing for a target that is not an issue or a session of its own', async () => {
    const { source, sent } = linear(activity);
    await expect(
      source.reply?.post(binding, { item: 'github:pr:1#2' }, 'x', 'k', 'answer'),
    ).resolves.toEqual({ ok: false, code: 'invalid' });
    expect(sent).toEqual([]);
  });
});

describe('the Linear source acknowledging a session', () => {
  it('shows a new session a passing thought at once, named by the delivery', async () => {
    const { source, sent } = linear(activity);
    await source.reply?.acknowledge?.(WORKSPACE, session(), 'delivery-1');
    expect(sent[0].variables).toEqual({
      input: {
        agentSessionId: SESSION,
        content: { type: 'thought', body: ACKNOWLEDGED },
        ephemeral: true,
        id: stableUuid('delivery-1', 'linear:ack'),
      },
    });
  });

  it('acknowledges nothing but a session, and never throws when Linear is down', async () => {
    const { source, sent } = linear(() => Response.json({}, { status: 502 }));
    const issue: Occurrence = {
      type: 'linear.issue.create',
      item: { provider: 'linear', kind: 'issue', id: ISSUE },
      occurredAt: NOW,
    };
    await source.reply?.acknowledge?.(WORKSPACE, issue, 'delivery-2');
    expect(sent).toEqual([]);
    await expect(
      source.reply?.acknowledge?.(WORKSPACE, session(), 'delivery-3'),
    ).resolves.toBeUndefined();
  });
});
