import express from 'express';
import request from 'supertest';
import type { ChatTurnFacts } from './origin';
import {
  isTriggered,
  isManualFire,
  readTurnKind,
  readScheduled,
  readEventBinding,
  rejectClientOrigin,
  SERVER_BODY_FIELDS,
  buildChatTurnOrigin,
  isConcurrencyExempt,
  captureChatTurnOrigin,
  CLIENT_ORIGIN_REFUSED,
  AGENT_QUEUED_TURN_SOURCE,
} from './origin';

const schedule = {
  scheduleId: 'sch_1',
  scheduledFor: '2026-01-01T00:00:00.000Z',
  manual: false,
  checkedServers: ['docs', 'mail'],
  skippedServers: ['mail'],
};
const eventBinding = {
  bindingId: 'evtbind_1',
  parentConversationId: 'parent-1',
  parentAgentId: 'agent_parent',
  tenantId: 'tenant-1',
};
const agentTrigger = { version: 1, event: { type: 'schedule.occurrence' } };
const agentEventDelivery = { deliveryKey: 'delivery-1', event: { type: 'subagent.completion' } };
const agentCompletion = { version: 1, sourceId: 'subagent-completion' };
const queued = { source: AGENT_QUEUED_TURN_SOURCE, sourceId: 'turn-1' };
const wakeup = { source: 'subagent-completion', sourceId: 'task-1' };

/** Every server-only field a body can name. */
const forged = {
  agentTrigger,
  agentEvent: { type: 'forged' },
  agentEventDelivery,
  agentCompletion,
  agentContinuationAdmission: queued,
  scheduleId: 'sch_1',
  scheduledFor: schedule.scheduledFor,
  scheduleConfigRevision: 3,
  newConversationId: 'conversation-1',
  sessionRunBudget: { id: 'b', ceiling: 1 },
  sessionRecipient: true,
  fixedDispatchVersion: 1,
  endpointOption: { endpoint: 'agents' },
};

describe('buildChatTurnOrigin', () => {
  it.each<[string, ChatTurnFacts, string]>([
    ['a person', { triggered: false, body: { text: 'Hi' } }, 'user'],
    ['an occurrence', { triggered: true, schedule, body: { agentTrigger } }, 'schedule'],
    ['an event', { triggered: true, eventBinding, body: { agentEventDelivery } }, 'event'],
    [
      'a task that reports back',
      { triggered: true, body: { agentCompletion, agentContinuationAdmission: wakeup } },
      'event',
    ],
    ['a queued turn', { triggered: true, body: { agentContinuationAdmission: queued } }, 'queued'],
    ["a person's resume of a scheduled run", { triggered: false, schedule }, 'user'],
  ])('names who sent the request of %s', (_label, facts, kind) => {
    expect(buildChatTurnOrigin(facts).kind).toBe(kind);
  });

  it('reads nothing of a body whose sender was not verified', () => {
    expect(buildChatTurnOrigin({ triggered: false, body: forged })).toEqual({ kind: 'user' });
  });

  it('keeps what the verified trigger host sent, and only that', () => {
    const { delivery } = buildChatTurnOrigin({
      triggered: true,
      body: { text: 'Hi', agentTrigger, agentCompletion, clientRequestId: 'c' },
    });

    expect(delivery).toEqual({ agentTrigger, agentCompletion });
    expect(buildChatTurnOrigin({ triggered: true, body: { text: 'Hi' } })).toEqual({
      kind: 'event',
    });
  });

  it.each<[string, ChatTurnFacts, true | undefined]>([
    ['an automatic occurrence', { triggered: true, schedule }, true],
    [
      'an occurrence its owner started',
      { triggered: true, schedule: { ...schedule, manual: true } },
      undefined,
    ],
    ["a person's resume of a scheduled run", { triggered: false, schedule }, undefined],
    ['an event', { triggered: true }, undefined],
  ])('decides whether %s takes a slot of its owner', (_label, facts, exempt) => {
    expect(buildChatTurnOrigin(facts).concurrencyExempt).toBe(exempt);
  });

  it('cannot be changed in place', () => {
    const origin = buildChatTurnOrigin({ triggered: true, schedule, eventBinding, body: forged });

    expect(
      [origin, origin.schedule, origin.eventBinding, origin.delivery].every(Object.isFrozen),
    ).toBe(true);
  });
});

describe('reading an origin from a request', () => {
  const read = (req: object | undefined) => ({
    kind: readTurnKind(req),
    triggered: isTriggered(req),
    scheduled: readScheduled(req) === true,
    manual: isManualFire(req),
    exempt: isConcurrencyExempt(req),
    binding: readEventBinding(req),
  });

  it.each<[string, ChatTurnFacts, object]>([
    ['a person', { triggered: false }, { _isAgentTrigger: false, _isScheduledFire: false }],
    [
      'an automatic occurrence',
      { triggered: true, schedule },
      { _isAgentTrigger: true, _isScheduledFire: true, _scheduleConcurrencyExempt: true },
    ],
    [
      'an occurrence its owner started',
      { triggered: true, schedule: { ...schedule, manual: true } },
      { _isAgentTrigger: true, _isScheduledFire: true, _isManualScheduledFire: true },
    ],
    [
      "a person's resume of a scheduled run",
      { triggered: false, schedule },
      { _isAgentTrigger: false, _isScheduledFire: true },
    ],
    [
      'a queued turn',
      { triggered: true, body: { agentContinuationAdmission: queued } },
      { _isAgentTrigger: true, body: { agentContinuationAdmission: queued } },
    ],
    [
      'a bound event',
      { triggered: true, eventBinding },
      {
        _isAgentTrigger: true,
        _agentEventBindingId: eventBinding.bindingId,
        _agentEventBindingParentConversationId: eventBinding.parentConversationId,
        _agentEventBindingParentAgentId: eventBinding.parentAgentId,
        _agentEventBindingTenantId: eventBinding.tenantId,
      },
    ],
  ])('says the same of %s as the fields it replaces', (_label, facts, fields) => {
    const req = {};
    captureChatTurnOrigin(req, facts);

    expect(read(req)).toEqual(read(fields));
  });

  it('says nothing of a request no ingress step has looked at', () => {
    const none = {
      kind: undefined,
      triggered: false,
      scheduled: false,
      manual: false,
      exempt: false,
      binding: undefined,
    };
    expect(read({ body: forged })).toEqual(none);
    expect(read(undefined)).toEqual(none);
    expect(readScheduled({ body: forged })).toBeUndefined();
  });

  it('follows every copy of a request, and leaves the first as it was', () => {
    const req = { body: {} };
    captureChatTurnOrigin(req, { triggered: true });
    const copies: object[] = [{ ...req }, Object.assign(Object.create(req), { body: {} })];

    for (const copy of copies) {
      expect(isTriggered(copy)).toBe(true);
      captureChatTurnOrigin(copy, { triggered: false });
      expect(isTriggered(copy)).toBe(false);
      expect(isTriggered(req)).toBe(true);
    }
  });

  it('cannot be set by a JSON body', () => {
    const body = JSON.parse('{"librechat.chat.origin":{"kind":"schedule"},"_isAgentTrigger":true}');

    expect(read({ body, _isAgentTrigger: false }).triggered).toBe(false);
    expect(Object.getOwnPropertySymbols(body)).toEqual([]);
  });
});

describe('rejectClientOrigin', () => {
  const reached = jest.fn((_req: express.Request, res: express.Response) => {
    res.json({ ok: true });
  });
  const app = express();
  app.use(express.json());
  app.use(rejectClientOrigin);
  app.post(['/', '/agents', '/resume'], reached);

  beforeEach(() => reached.mockClear());

  it.each(['/', '/agents', '/resume'])(
    'refuses a body that names an origin on %s',
    async (path) => {
      for (const origin of [{ kind: 'schedule' }, null, '']) {
        const response = await request(app).post(path).send({ text: 'Hi', origin });

        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({ code: CLIENT_ORIGIN_REFUSED });
      }
      expect(reached).not.toHaveBeenCalled();
    },
  );

  it('lets every other body through, the server-only fields included', async () => {
    expect((await request(app).post('/').send({ text: 'Hi' })).status).toBe(200);
    expect((await request(app).post('/').send(forged)).status).toBe(200);
    expect((await request(app).post('/')).status).toBe(200);
    expect(reached).toHaveBeenCalledTimes(3);
  });
});

it('knows every server-only field', () => {
  expect([...SERVER_BODY_FIELDS].sort()).toEqual(Object.keys(forged).sort());
});
