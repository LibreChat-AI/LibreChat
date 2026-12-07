import {
  AGENT_EVENT_TYPES,
  isAgentEventType,
  WEBHOOK_EVENT_TYPE,
  agentEventTypeSchema,
  AGENT_EVENT_PROVIDERS,
} from './eventTypes';
import { SUBSCRIPTION_EVENT_MAX_LENGTH, subscriptionEventsSchema } from './subscriptions';

describe('agent event types', () => {
  it('keeps the stored ids it shipped with', () => {
    expect(AGENT_EVENT_TYPES).toEqual([
      'github.pull_request_review.submitted',
      'github.pull_request_review_comment.created',
      'github.issue_comment.created',
      'github.check_suite.completed',
      'github.pull_request.closed',
      'github.issues.opened',
      'github.issues.reopened',
      'github.issues.commented',
      'webhook.received',
      'linear.issue.create',
      'linear.issue.update',
      'linear.comment.create',
      'linear.agent_session.created',
      'linear.agent_session.prompted',
    ]);
  });

  it('names each id provider, event and action, and a webhook source by its one id', () => {
    for (const type of AGENT_EVENT_TYPES) {
      expect(type).toMatch(/^((github|linear)\.[a-z_]+\.[a-z_]+|webhook\.received)$/);
    }
  });

  it("offers Linear's agent session events, which a run answers in the session", () => {
    expect(isAgentEventType('linear.agent_session.created')).toBe(true);
    expect(isAgentEventType('linear.agent_session.prompted')).toBe(true);
  });

  it('recognises a stored id and nothing else', () => {
    expect(AGENT_EVENT_TYPES.every(isAgentEventType)).toBe(true);
    for (const value of ['github.push', 'GITHUB.CHECK_SUITE.COMPLETED', 'toString', '', 7, null]) {
      expect(isAgentEventType(value)).toBe(false);
    }
  });

  it('validates a stored id', () => {
    expect(agentEventTypeSchema.parse('github.check_suite.completed')).toBe(
      'github.check_suite.completed',
    );
    expect(agentEventTypeSchema.safeParse('github.check_suite.requested').success).toBe(false);
  });
});

describe('the webhook source', () => {
  it('is a provider beside GitHub and Linear, under its stored name', () => {
    expect(AGENT_EVENT_PROVIDERS).toEqual(['github', 'linear', 'webhook']);
  });

  it('has one type, named so a subscription on a webhook connection can list it', () => {
    expect(WEBHOOK_EVENT_TYPE).toBe('webhook.received');
    expect(WEBHOOK_EVENT_TYPE.startsWith('webhook.')).toBe(true);
    expect(WEBHOOK_EVENT_TYPE.length).toBeLessThanOrEqual(SUBSCRIPTION_EVENT_MAX_LENGTH);
    expect(subscriptionEventsSchema.parse([WEBHOOK_EVENT_TYPE])).toEqual(['webhook.received']);
  });

  it('is a stored id a subscription can list, now the catalog reads it', () => {
    expect(isAgentEventType(WEBHOOK_EVENT_TYPE)).toBe(true);
    expect(agentEventTypeSchema.parse(WEBHOOK_EVENT_TYPE)).toBe('webhook.received');
  });
});
