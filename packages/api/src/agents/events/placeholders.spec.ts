import { PLACEHOLDER_VALUE_MAX, PLACEHOLDERS_MAX } from 'librechat-data-provider';
import type { Connection, Subscription } from 'librechat-data-provider';
import type { AgentTriggerEnvelope } from '~/agents/triggers/envelope';
import type { Payload } from './fixtures.helper';
import type { Occurrence } from './catalog';
import type { RouteDeps } from './route';
import {
  reviewCommentCreated,
  issueCommentCreated,
  checkSuiteCompleted,
  pullRequestClosed,
  INSTALLATION_ID,
  reviewSubmitted,
  HEAD_SHA,
  set,
} from './fixtures.helper';
import { issueCreated, commentCreated, WORKSPACE } from './linear/fixtures.helper';
import { createAgentTriggerBatchEnvelope } from '~/agents/triggers/batch';
import { createRoute } from './route';
import { normalize } from './catalog';
import { fill } from './placeholders';

function read(provider: 'github' | 'linear', event: string, body: Payload): Occurrence[] {
  const outcome = normalize(provider, event, body);
  if (!outcome.ok) throw new Error(`fixture did not read: ${JSON.stringify(outcome.error)}`);
  return outcome.value;
}

const subscription = (provider: string, prompt: string, events: string[]): Subscription => ({
  id: `sub_${provider}`,
  user: 'owner',
  connection: `conn_${provider}`,
  agentId: 'agent_root',
  events,
  target: 'new',
  prompt,
  actors: 'any',
  bots: true,
  enabled: true,
  watch: false,
  revision: 3,
});

/**
 * Routes parsed events through the real router to one subscription and returns what it queued:
 * the envelopes the trigger host fills placeholders in.
 */
async function queued(
  provider: 'github' | 'linear',
  prompt: string,
  occurrences: Occurrence[],
): Promise<AgentTriggerEnvelope[]> {
  const envelopes: AgentTriggerEnvelope[] = [];
  const types = occurrences.map((occurrence) => occurrence.type);
  const route = createRoute({
    match: async () => [subscription(provider, prompt, types)],
    enqueue: async (envelope) => {
      envelopes.push(envelope);
      return { replayed: false } as Awaited<ReturnType<RouteDeps['enqueue']>>;
    },
    access: async () => 'write',
    now: () => 1_000,
  });
  const connection: Pick<Connection, 'id' | 'tenantId' | 'installation'> = {
    id: `conn_${provider}`,
    installation: provider === 'github' ? String(INSTALLATION_ID) : WORKSPACE,
  };
  await route({ verified: { digest: 'a'.repeat(64) }, occurrences, connection });
  return envelopes;
}

const filled = (envelope: AgentTriggerEnvelope) =>
  fill(envelope.input, envelope.event.type, envelope.event.occurredAt, envelope.event.payload);

describe('placeholders in a subscription instructions', () => {
  it('fills in the safe fields of a GitHub review, as the router queued it', async () => {
    const [envelope] = await queued(
      'github',
      'Review {{repo}}#{{number}} ({{ review.state }}) by {{actor}} on {{base}} at {{sha}}: {{url}}',
      read('github', 'pull_request_review', reviewSubmitted()),
    );
    // The router queues the instructions as written: a window gathers only equal inputs.
    expect(envelope.input).toContain('{{repo}}');
    expect(filled(envelope)).toBe(
      `Review example-org/widgets#42 (changes_requested) by example-reviewer on main at ${HEAD_SHA}: ` +
        'https://github.com/example-org/widgets/pull/42#pullrequestreview-3100',
    );
  });

  it('fills a field each event type has its own way: a check result, how a pull request closed', async () => {
    const [suite] = await queued(
      'github',
      '{{check.conclusion}}|{{review.state}}|{{outcome}}',
      read('github', 'check_suite', checkSuiteCompleted()),
    );
    expect(filled(suite)).toBe('failure||');
    const [closed] = await queued(
      'github',
      '{{outcome}} by {{actor}}|{{check.conclusion}}',
      read('github', 'pull_request', pullRequestClosed()),
    );
    expect(filled(closed)).toBe('merged by example-maintainer|');
  });

  it('never fills in text people wrote, and leaves a name it does not know as written', async () => {
    const [envelope] = await queued(
      'github',
      'T={{title}} B={{body}} L={{labels}} X={{nonsense}} Y={{ review.state.extra }} R={{repo}}',
      read('github', 'pull_request_review', reviewSubmitted()),
    );
    expect(filled(envelope)).toBe(
      'T={{title}} B={{body}} L={{labels}} X={{nonsense}} Y={{ review.state.extra }} R=example-org/widgets',
    );
  });

  it('fills a field the event does not have with nothing', async () => {
    const body = set(reviewCommentCreated(), 'comment.commit_id', undefined);
    const [envelope] = await queued(
      'github',
      '[{{sha}}][{{review.state}}][{{number}}]',
      read('github', 'pull_request_review_comment', body),
    );
    expect(filled(envelope)).toBe('[][][42]');
    // A field the provider has but this event type does not carry is filled with nothing too.
    const [comment] = await queued(
      'github',
      '[{{sha}}][{{base}}][{{check.conclusion}}][{{nonsense}}]',
      read('github', 'issue_comment', issueCommentCreated()),
    );
    expect(filled(comment)).toBe('[][][][{{nonsense}}]');
  });

  it('places a value literally: one that looks like a placeholder is not filled in again', async () => {
    const sneaky = set(reviewSubmitted(), 'pull_request.base.ref', '{{repo}}');
    const [envelope] = await queued(
      'github',
      'base={{base}}',
      read('github', 'pull_request_review', sneaky),
    );
    expect(filled(envelope)).toBe('base={{repo}}');
  });

  it('cuts what a gathered turn joins to the most one placeholder holds, on one line', () => {
    const url = (n: number) => `https://example.com/${String(n).repeat(1_000)}`;
    const event = (n: number) => ({
      type: 'github.pull_request_review.submitted',
      occurredAt: 2_000 + n,
      actor: { login: `user-${n}` },
      url: url(n),
    });
    const payload = {
      repo: { name: 'a/b' },
      item: { number: 1 },
      actor: { login: 'root' },
      url: url(0),
      more: [event(1), event(2)],
    };
    const out = fill('{{url}}', 'github.pull_request_review.submitted', 1_000, payload);
    expect(out).toHaveLength(PLACEHOLDER_VALUE_MAX);
    expect(out.startsWith(`${url(0)}, https://example.com/1`)).toBe(true);
    expect(out).not.toMatch(/[\r\n]/);
  });

  it('fills in a Linear issue’s identifier and link, but never the names people gave', async () => {
    const [created] = await queued(
      'linear',
      'Triage {{identifier}} ({{url}}) by {{actor}} in {{state}}: {{title}}',
      read('linear', 'Issue', issueCreated()),
    );
    expect(filled(created)).toBe(
      'Triage ENG-123 (https://linear.app/example/issue/ENG-123/fix-accessibility-on-checkout-page) ' +
        'by {{actor}} in {{state}}: {{title}}',
    );
    const [comment] = await queued(
      'linear',
      'Answer on {{identifier}}',
      read('linear', 'Comment', commentCreated()),
    );
    expect(filled(comment)).toBe('Answer on ENG-123');
  });

  it('fills in a webhook source sender’s name for its event', () => {
    const payload = {
      provider: 'webhook',
      type: 'webhook.received',
      item: { provider: 'webhook', kind: 'event', id: 'evt_1', key: 'webhook:evt_1' },
      occurredAt: 1_000,
      kind: 'invoice.paid',
      text: '{"amount": 10}',
      bytes: 14,
    };
    expect(fill('Handle {{type}}: {{body}} {{repo}}', 'webhook.received', 1_000, payload)).toBe(
      'Handle invoice.paid: {{body}} {{repo}}',
    );
  });

  it('fills a gathered turn with the distinct values of its events, oldest first', async () => {
    const first = read('github', 'pull_request_review', reviewSubmitted());
    const later = set(reviewSubmitted(), 'review.state', 'approved');
    const approved = read(
      'github',
      'pull_request_review',
      set(
        set(later, 'review.submitted_at', '2026-11-20T11:00:00Z'),
        'sender.login',
        'example-lead',
      ),
    );
    const [one, two] = [
      ...(await queued('github', 'P={{repo}}#{{number}} S={{review.state}} A={{actor}}', first)),
      ...(await queued('github', 'P={{repo}}#{{number}} S={{review.state}} A={{actor}}', approved)),
    ];
    // The trigger store gathers deliveries whose windows match into the root's turn.
    const gathered = createAgentTriggerBatchEnvelope({ deliveryKey: 'root', envelope: one }, [
      { deliveryKey: 'member', envelope: two },
    ]);
    expect(filled(gathered)).toBe(
      'P=example-org/widgets#42 S=changes_requested, approved A=example-reviewer, example-lead',
    );
  });

  it('fills at most the most placeholders one set of instructions is filled in at', () => {
    const payload = { repo: { name: 'a/b' }, item: { number: 1 }, actor: { login: 'x' } };
    const prompt = '{{repo}}'.repeat(PLACEHOLDERS_MAX + 2);
    const out = fill(prompt, 'github.pull_request_review.submitted', 1_000, payload);
    expect(out).toBe('a/b'.repeat(PLACEHOLDERS_MAX) + '{{repo}}{{repo}}');
  });

  it('leaves instructions without placeholders, or for an unknown provider, as they are', () => {
    const payload = { repo: { name: 'a/b' }, item: { number: 1 }, actor: { login: 'x' } };
    expect(fill('Plain text.', 'github.pull_request_review.submitted', 1, payload)).toBe(
      'Plain text.',
    );
    expect(fill('{{repo}}', 'other.thing', 1, payload)).toBe('{{repo}}');
    expect(fill('{{repo}}', 'github.pull_request_review.submitted', 1, undefined)).toBe('');
  });
});
