import type { ChatTurnFacts } from './origin';
import { hasOtherReaders, readMemoryReader } from './state';
import { SUBSCRIPTION_SOURCE } from '../authority/context';
import { applyTurnMemoryPolicy } from './policy';
import { asTurn } from './turn.helper';

type Restored = Parameters<typeof applyTurnMemoryPolicy>[1];

const event = (type: string, id = `${type}-1`) => ({
  id: 'event-1',
  type: 'lead.created',
  occurredAt: 1,
  source: { type, id },
});
const key = { subject: { kind: 'key', id: 'key-1' } } as const;

function open(
  body: Record<string, unknown>,
  facts: Partial<ChatTurnFacts> = { triggered: true },
  restored?: Restored,
) {
  const req = {
    user: { id: 'user-1' },
    ...asTurn({ ...facts, body }),
    body: { agent_id: 'agent-1', clientRequestId: 'trigger_abc', ...body },
  };
  applyTurnMemoryPolicy(req);
  /** What the resume controller does once it has read the paused run. */
  if (restored) applyTurnMemoryPolicy(req, restored);
  return req;
}
const read = (...turn: Parameters<typeof open>) => readMemoryReader(open(...turn));
const isShared = (...turn: Parameters<typeof open>) => hasOtherReaders(open(...turn));

describe('who a turn of the chat route answers', () => {
  const posted = event('remote_api_key');

  it.each<[string, Record<string, unknown>]>([
    ['a new chat', { agentTrigger: { event: posted } }],
    ['a chat it waited for', { agentEvent: posted }],
    ['a bound chat', { agentEventDelivery: { deliveryKey: 'trigger_def', event: posted } }],
    [
      'work that such a run sent to the background',
      { agentEvent: event('internal'), agentCompletion: { version: 1, trigger: key } },
    ],
    [
      'a bound chat that goes on with such work',
      {
        agentEventDelivery: {
          deliveryKey: 'trigger_def',
          event: event('internal'),
          trigger: key,
        },
      },
    ],
    [
      'an event that names no key',
      { agentTrigger: { event: { ...posted, source: { type: posted.source.type } } } },
    ],
  ])('is the holder of the key that sent an event, for %s', (_name, body) => {
    expect(read(body)).toBe('key');
  });

  it.each<[string, Record<string, unknown>]>([
    ['an event of a subscription', { agentTrigger: { event: event(SUBSCRIPTION_SOURCE) } }],
    [
      'a queued message',
      { agentEvent: event('internal'), agentContinuationAdmission: { source: 'queued-turn' } },
    ],
    [
      'work that a chat sent to the background',
      { agentEvent: event('internal'), agentCompletion: { version: 1 } },
    ],
    [
      'a Discord message',
      { agentTrigger: { event: { ...event('discord'), type: 'discord.ask' } } },
    ],
  ])('is the person for %s', (_name, body) => {
    expect(read(body)).toBe('person');
  });

  it('is the person for a schedule', () => {
    const schedule = { scheduleId: 'schedule-1', scheduledFor: '2026-01-01T00:00:00.000Z' };
    const facts = { triggered: true, schedule: { ...schedule, manual: false } };
    expect(read(schedule, facts)).toBe('person');
  });

  it('is the person for their own message, whatever its body says', () => {
    expect(read({}, { triggered: false })).toBe('person');
    expect(read({ agentTrigger: { event: posted } }, { triggered: false })).toBe('person');
    expect(readMemoryReader({})).toBe('person');
  });

  it('stays the same when the person answers what a paused run asks', () => {
    const approval = { triggered: false };
    const delivery = { event: { id: 'event-1', type: 'lead.created', occurredAt: 1 } };
    expect(read({}, approval, { ...key, delivery })).toBe('key');
    expect(read({}, approval, { subject: { kind: 'schedule', id: 'schedule-1' } })).toBe('person');
    expect(read({}, approval, { subject: { kind: 'subscription', id: 's-1' } })).toBe('person');
    expect(read({}, approval, { delivery })).toBe('person');
  });
});

describe('whether others can read the answer', () => {
  const discord = { ...event('discord'), type: 'discord.ask' };
  const asked = { delivery: { event: { id: 'event-1', type: 'discord.ask', occurredAt: 1 } } };

  it.each<[string, Record<string, unknown>]>([
    ['a Discord message', { agentTrigger: { event: discord } }],
    [
      'work that a Discord message sent to the background',
      {
        agentEvent: event('internal'),
        agentCompletion: { version: 1, trigger: { origin: asked } },
      },
    ],
    ['an event of a subscription', { agentTrigger: { event: event(SUBSCRIPTION_SOURCE) } }],
    ['an event that an API key sent', { agentTrigger: { event: event('remote_api_key') } }],
    [
      'a subscription event that does not say which',
      {
        agentTrigger: {
          event: {
            ...event(SUBSCRIPTION_SOURCE),
            source: { type: SUBSCRIPTION_SOURCE },
          },
        },
      },
    ],
  ])('says so for %s', (_name, body) => {
    expect(isShared(body)).toBe(true);
  });

  it('says so for an API caller that keeps memories out', () => {
    expect(hasOtherReaders({ body: { memory: 'none' } })).toBe(true);
    expect(hasOtherReaders({ body: {} })).toBe(false);
    expect(hasOtherReaders(undefined)).toBe(false);
  });

  it('does not for what only the person reads', () => {
    const triggered = { triggered: true };
    const schedule = { scheduleId: 'schedule-1', scheduledFor: '2026-01-01T00:00:00.000Z' };
    expect(isShared({}, { triggered: false })).toBe(false);
    expect(isShared({ agentTrigger: { event: discord } }, { triggered: false })).toBe(false);
    expect(isShared(schedule, { ...triggered, schedule: { ...schedule, manual: false } })).toBe(
      false,
    );
    expect(isShared({ agentEvent: event('internal'), agentCompletion: { version: 1 } })).toBe(
      false,
    );
  });

  it('stays the same when the person answers what a paused run asks', () => {
    const approval = { triggered: false };
    expect(isShared({}, approval, asked)).toBe(true);
    expect(isShared({}, approval, key)).toBe(true);
    expect(isShared({}, approval, { subject: { kind: 'subscription', id: 's-1' } })).toBe(true);
    expect(isShared({}, approval, { subject: { kind: 'schedule', id: 's-1' } })).toBe(false);
  });
});
