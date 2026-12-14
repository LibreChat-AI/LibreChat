import type { AgentTriggerDeliveryRecord } from './engine';
import { createAgentTriggerBatchEnvelope } from './batch';
import { createAgentTriggerEnvelope } from './envelope';
import { replyTarget } from '../events/reply';

const boundEnvelope = (index: number, overrides: { conversationId?: string } = {}) =>
  createAgentTriggerEnvelope({
    mode: 'continue',
    requestId: `request-${index}`,
    deliveryId: `delivery-${index}`,
    receivedAt: 100 + index,
    principal: { id: '507f1f77bcf86cd799439011', tenantId: 'tenant-1' },
    target: {
      agentId: 'commentator',
      conversationId: overrides.conversationId ?? 'child-thread',
      parentMessageId: 'placeholder',
      bindingId: `evtbind_${'a'.repeat(48)}`,
      sourceKeyId: 'source-key',
    },
    event: {
      id: `event-${index}`,
      type: index === 3 ? 'game.completed' : 'game.started',
      occurredAt: index === 1 ? 30 : index * 10,
      source: { id: 'source-key', type: 'remote_api_key' },
      payload: { gameId: `game-${index}` },
    },
    input: `Comment on game ${index}.`,
  });

const delivery = (
  index: number,
  overrides: Partial<AgentTriggerDeliveryRecord> = {},
): AgentTriggerDeliveryRecord => ({
  id: `row-${index}`,
  user: '507f1f77bcf86cd799439011',
  claimToken: 'claim-token',
  deliveryKey: `trigger-${index}`,
  fingerprint: `fingerprint-${index}`,
  orderingKey: 'commentary-lane',
  laneSequence: index,
  envelope: boundEnvelope(index),
  status: 'batched',
  attempts: 0,
  availableAt: new Date(0),
  createdAt: new Date(index),
  ...overrides,
});

describe('createAgentTriggerBatchEnvelope', () => {
  it('renders every event in deterministic source order with a compact type summary', () => {
    const root = delivery(1, { status: 'leased' });
    const envelope = createAgentTriggerBatchEnvelope(root, [delivery(3), delivery(2)]);
    const input = JSON.parse(envelope.input) as {
      kind: string;
      count: number;
      summary: { eventTypes: Array<{ type: string; count: number }> };
      events: Array<{ deliveryId: string; event: { id: string }; input: string }>;
    };

    expect(input).toEqual({
      kind: 'librechat.agent_event_batch',
      version: 1,
      count: 3,
      summary: {
        eventTypes: [
          { type: 'game.completed', count: 1 },
          { type: 'game.started', count: 2 },
        ],
      },
      events: [
        expect.objectContaining({
          deliveryId: 'delivery-2',
          event: {
            id: 'event-2',
            type: 'game.started',
            occurredAt: 20,
            source: { id: 'source-key', type: 'remote_api_key' },
            payload: { gameId: 'game-2' },
          },
        }),
        expect.objectContaining({
          deliveryId: 'delivery-1',
          event: {
            id: 'event-1',
            type: 'game.started',
            occurredAt: 30,
            source: { id: 'source-key', type: 'remote_api_key' },
            payload: { gameId: 'game-1' },
          },
        }),
        expect.objectContaining({
          deliveryId: 'delivery-3',
          event: {
            id: 'event-3',
            type: 'game.completed',
            occurredAt: 30,
            source: { id: 'source-key', type: 'remote_api_key' },
            payload: { gameId: 'game-3' },
          },
        }),
      ],
    });
  });

  it('fails closed if a persisted member does not share the bound child', () => {
    const incompatible = delivery(2, { envelope: boundEnvelope(2, { conversationId: 'other' }) });
    expect(() => createAgentTriggerBatchEnvelope(delivery(1), [incompatible])).toThrow(
      'do not share one bound child',
    );
  });
});

describe('createAgentTriggerBatchEnvelope for a subscription window', () => {
  const windowed = (
    index: number,
    overrides: {
      mode?: 'fire' | 'continue';
      user?: string;
      tenantId?: string;
      agentId?: string;
      conversationId?: string;
      source?: string;
      input?: string;
      revision?: number;
    } = {},
  ) => {
    const shared = {
      requestId: `request-${index}`,
      deliveryId: `delivery-${index}`,
      receivedAt: 100 + index,
      principal: {
        id: overrides.user ?? '507f1f77bcf86cd799439011',
        tenantId: overrides.tenantId ?? 'tenant-1',
      },
      event: {
        id: `event-${index}`,
        type: index === 1 ? 'pr.review' : 'pr.comment',
        occurredAt: index === 1 ? 30 : index * 10,
        source: { id: overrides.source ?? 'sub_1', type: 'subscription' },
        payload: { item: { key: 'pr#1' }, text: `event ${index}` },
      },
      input: overrides.input ?? 'Read the event.',
    };
    const agentId = overrides.agentId ?? 'reviewer';
    if (overrides.mode === 'continue') {
      return createAgentTriggerEnvelope({
        ...shared,
        mode: 'continue',
        target: {
          agentId,
          conversationId: overrides.conversationId ?? 'watching',
          parentMessageId: 'placeholder',
        },
      });
    }
    return createAgentTriggerEnvelope({
      ...shared,
      mode: 'fire',
      target: { agentId },
      run: { metadata: { revision: overrides.revision ?? 0 } },
    });
  };

  const row = (index: number, envelope = windowed(index)) =>
    delivery(index, { envelope, status: index === 1 ? 'leased' : 'batched' });

  it('keeps the root turn and lists the other events in its payload, oldest first', () => {
    const first = windowed(1);
    const envelope = createAgentTriggerBatchEnvelope(row(1, first), [row(4), row(2)]);
    expect(envelope).toEqual({
      ...first,
      event: {
        ...first.event,
        payload: {
          item: { key: 'pr#1' },
          text: 'event 1',
          more: [
            { item: { key: 'pr#1' }, text: 'event 2' },
            { item: { key: 'pr#1' }, text: 'event 4' },
          ],
        },
      },
    });
    // The prompt is the subscription's alone: nothing an outsider wrote is put into it.
    expect(envelope.input).toBe('Read the event.');
  });

  it('replies once for the events joined into a start, where the start replies', () => {
    const threaded = (index: number) => {
      const envelope = windowed(index);
      const payload = { ...(envelope.event.payload as object), thread: `${index}00` };
      return { ...envelope, event: { ...envelope.event, payload } };
    };
    const envelope = createAgentTriggerBatchEnvelope(row(1, threaded(1)), [row(2, threaded(2))]);
    // The joined event rides in the start's turn, whose run is recorded under the start's
    // delivery alone, so the one reply goes to the start's thread, not the joined event's.
    expect(replyTarget(envelope.event.payload)).toEqual({ item: 'pr#1', thread: '100' });
    expect(envelope.event.payload).toMatchObject({ more: [{ thread: '200' }] });
  });

  it('gathers a continuation into a watching conversation the same way', () => {
    const root = row(1, windowed(1, { mode: 'continue' }));
    const envelope = createAgentTriggerBatchEnvelope(root, [
      row(2, windowed(2, { mode: 'continue' })),
    ]);
    expect(envelope.mode).toBe('continue');
    expect(envelope.event.payload).toMatchObject({ more: [{ text: 'event 2' }] });
  });

  it.each([
    ['another subscription', { source: 'sub_2' }],
    ['another owner', { user: '507f1f77bcf86cd799439012' }],
    ['another tenant', { tenantId: 'tenant-2' }],
    ['another agent', { agentId: 'other' }],
    ['another prompt', { input: 'Summarise the event.' }],
    ['another revision', { revision: 1 }],
    ['another kind of turn', { mode: 'continue' as const }],
  ])('refuses a member of %s', (_name, overrides) => {
    expect(() => createAgentTriggerBatchEnvelope(row(1), [row(2, windowed(2, overrides))])).toThrow(
      'do not share one destination',
    );
  });

  it('refuses a member that continues another conversation', () => {
    const root = row(1, windowed(1, { mode: 'continue' }));
    const stray = row(2, windowed(2, { mode: 'continue', conversationId: 'elsewhere' }));
    expect(() => createAgentTriggerBatchEnvelope(root, [stray])).toThrow(
      'do not share one destination',
    );
  });
});
