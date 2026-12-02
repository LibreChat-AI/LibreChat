import type { AgentEventType, Subscription } from 'librechat-data-provider';
import { preview, sample } from './preview';
import { match } from './route';

const subscription = (overrides: Partial<Subscription> = {}): Subscription =>
  ({
    id: 'sub_1',
    user: 'user_1',
    agentId: 'agent_1',
    connection: 'conn_1',
    events: ['github.pull_request_review.submitted'],
    target: 'new',
    prompt: 'Read it.',
    actors: 'write',
    bots: false,
    enabled: true,
    revision: 'rev_1',
    ...overrides,
  }) as Subscription;

describe('preview', () => {
  it("fills a webhook sample's placeholders as a real delivery's are", () => {
    const result = preview(
      subscription({
        events: ['webhook.received' as AgentEventType],
        filters: { types: ['invoice.paid'] },
        actors: 'any',
        prompt: 'Handle {{type}}.',
      }),
      'webhook.received' as AgentEventType,
    );
    expect(result).toMatchObject({ matched: true, input: 'Handle invoice.paid.' });
  });

  it('says a follow-only subscription runs only in a chat that already follows the item', () => {
    const result = preview(
      subscription({ group: { by: 'item', only: true } } as Partial<Subscription>),
      'github.pull_request_review.submitted',
    );
    expect(result).toMatchObject({ matched: true, target: 'following' });
  });

  it('gives a webhook sample a name a prefix filter accepts', () => {
    const watched = subscription({
      events: ['webhook.received' as AgentEventType],
      filters: { types: ['invoice.*'] },
      actors: 'any',
    });
    expect(match(watched, sample(watched, 'webhook.received' as AgentEventType))).toBeNull();
  });

  it('fills a pull request sample from the repository and branch the subscription is limited to', () => {
    const result = preview(
      subscription({
        filters: { repositories: ['acme/widgets'], branches: ['main'] },
        prompt: '{{repo}}#{{number}} on {{base}}',
      }),
      'github.pull_request_review.submitted',
    );
    expect(result.matched).toBe(true);
    expect(result.input.startsWith('acme/widgets#1')).toBe(true);
    expect(result.actorChecked).toBe(false);
  });

  it('fills a Linear sample from the team the subscription is limited to', () => {
    const linear = subscription({
      events: ['linear.issue.created' as AgentEventType],
      filters: { teams: ['ENG'] },
      actors: 'any',
    });
    const result = preview(linear, 'linear.issue.created' as AgentEventType);
    expect(result).toMatchObject({ matched: true, sample: { label: 'ENG-1' }, actorChecked: true });
  });
});
