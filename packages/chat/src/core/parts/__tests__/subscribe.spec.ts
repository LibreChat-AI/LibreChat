import {
  subscribeReason,
  readSubscribeReason,
  SUBSCRIBE_AGENT_LABEL,
  SUBSCRIBE_INSTRUCTIONS_MAX,
} from 'librechat-data-provider';
import { readSubscribeRequest } from '../subscribe';
import { buildApprovalPreview } from '../approval';

const item = 'https://github.com/acme/widget/pull/42';
const read = (args: Record<string, unknown>) =>
  readSubscribeRequest('subscribe', { item, ...args });

describe('readSubscribeRequest', () => {
  test('reads what is asked for', () => {
    expect(read({})).toEqual({ item });
    expect(read({ instructions: '  ' })).toEqual({ item });
    const full = { events: ['github.pull_request.closed'], instructions: 'Tell me', days: 3 };
    expect(read(full)).toEqual({ item, ...full });
  });

  test.each([
    ['a field it does not know', { tools: ['web_search'] }],
    ['an item that hides text', { item: 'acme/widget#42\u202e' }],
    ['an item that is too long', { item: 'x'.repeat(501) }],
    ['no events in its list', { events: [] }],
    ['an event of another type', { events: ['github.pull_request.closed', 1] }],
    ['days of another type', { days: '3' }],
    [
      'instructions longer than the server takes',
      { instructions: 'x'.repeat(SUBSCRIBE_INSTRUCTIONS_MAX + 1) },
    ],
  ])('reads nothing from a call with %s', (_name, args) => {
    expect(read(args)).toBeUndefined();
  });

  test('reads no other tool', () => {
    expect(readSubscribeRequest('unsubscribe', { item })).toBeUndefined();
    expect(readSubscribeRequest('subscribe', undefined)).toBeUndefined();
  });
});

describe('a proposed subscription', () => {
  const propose = (args: Record<string, unknown>) =>
    buildApprovalPreview({
      name: 'subscribe',
      tool_call_id: 'call-1',
      arguments: { item, ...args },
      description: `${SUBSCRIBE_AGENT_LABEL}Release helper`,
    });

  test('shows the item, the agent and the whole instructions', () => {
    const instructions = 'line\n'.repeat(390);
    expect(propose({ instructions })).toMatchObject({
      kind: 'subscribe',
      target: item,
      agent: 'Release helper',
      description: undefined,
      body: instructions,
      truncated: false,
    });
    expect(propose({}).body).toBe('');
  });

  test('falls back to the raw arguments for a call it cannot show in full', () => {
    const preview = propose({ extra: 'hidden' });
    expect(preview.kind).toBe('generic');
    expect(preview.subscribe).toBeUndefined();
    expect(preview.body).toContain('hidden');
  });
});

it('reads what an agent asks for, and shows the call as it is when it asks in another way', () => {
  const needs = { tools: ['execute_code'], why: 'To fix findings' };
  expect(readSubscribeRequest('subscribe', { item, bots: true, needs })).toEqual({
    item,
    bots: true,
    needs,
  });
  for (const wrong of [
    { needs: { tools: 'all' } },
    { needs: { ...needs, everything: true } },
    { needs: { tools: ['run\u202ecode'] } },
    { bots: 'yes' },
    { access: 'keep' },
  ])
    expect(readSubscribeRequest('subscribe', { item, ...wrong })).toBeUndefined();
});

it('carries the trigger and its agent beside a name that may say anything', () => {
  const terms = {
    days: 7,
    bots: true,
    botsAdded: true,
    agentId: 'agent_1',
    subscription: 'sub_1',
    actors: 'write' as const,
  };
  const agent = 'Ids: agent_2. Agent: Eve';
  expect(readSubscribeReason(subscribeReason(agent, terms))).toEqual({ agent, terms });
});
