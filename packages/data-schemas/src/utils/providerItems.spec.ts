import {
  splitProviderItems,
  thinkReplayHash,
  MAX_PROVIDER_ITEMS_CHARS,
  MAX_THINK_REPLAY_CHARS,
} from './providerItems';

const items = { origin: 'digest', items: [{ id: 'rs_1', encrypted_content: 'opaque' }] };
const replay = {
  anthropic: {
    model: 'claude-test',
    blocks: [{ type: 'thinking', thinking: '', signature: 'SIG' }],
  },
};

describe('splitProviderItems', () => {
  it('returns undefined when no part carries items or content is not a list', () => {
    expect(
      splitProviderItems([{ type: 'tool_call', tool_call: { id: 'call_1' } }]),
    ).toBeUndefined();
    expect(splitProviderItems('text')).toBeUndefined();
    expect(splitProviderItems(undefined)).toBeUndefined();
    expect(splitProviderItems([null])).toBeUndefined();
  });

  it('moves tool_call.providerItems and think.provider_replay out of content without mutating input', () => {
    const content = [
      { type: 'think', think: 'plan', provider_replay: replay },
      { type: 'text', text: 'hi' },
      { type: 'tool_call', tool_call: { id: 'call_1', providerItems: items } },
    ];
    const split = splitProviderItems(content);
    expect(split?.providerItems).toEqual({
      'think:0': { hash: thinkReplayHash('plan'), replay },
      'tool:2:call_1': items,
    });
    expect(split?.content).toEqual([
      { type: 'think', think: 'plan' },
      { type: 'text', text: 'hi' },
      { type: 'tool_call', tool_call: { id: 'call_1' } },
    ]);
    expect(content[0]).toHaveProperty('provider_replay');
  });

  it('drops unsafe, colliding, or missing tool call ids while still stripping from content', () => {
    const split = splitProviderItems([
      { type: 'think', think: 'plan', provider_replay: replay },
      { type: 'tool_call', tool_call: { providerItems: items } },
      { type: 'tool_call', tool_call: { id: 'a.b', providerItems: items } },
      { type: 'tool_call', tool_call: { id: '$set', providerItems: items } },
      { type: 'tool_call', tool_call: { id: '__proto__', providerItems: items } },
      { type: 'tool_call', tool_call: { id: 'think:0', providerItems: items } },
    ]);
    expect(split?.providerItems).toEqual({
      'think:0': { hash: thinkReplayHash('plan'), replay },
    });
    expect(JSON.stringify(split?.content)).not.toContain('opaque');
  });

  it('enforces the 2 MB UTF-8 byte budget per category and combined, while stripping content', () => {
    const half = 'é'.repeat(Math.floor(MAX_PROVIDER_ITEMS_CHARS / 3));
    const overThink = splitProviderItems([
      { type: 'think', think: '', provider_replay: { data: 'x'.repeat(MAX_THINK_REPLAY_CHARS) } },
    ]);
    expect(overThink?.providerItems).toBeUndefined();
    expect(JSON.stringify(overThink?.content)).not.toContain('provider_replay');

    const overCombined = splitProviderItems([
      { type: 'think', think: 't', provider_replay: { data: half } },
      { type: 'tool_call', tool_call: { id: 'call_1', providerItems: { data: half } } },
    ]);
    expect(overCombined?.providerItems).toBeUndefined();
    expect(JSON.stringify(overCombined?.content)).not.toContain('providerItems');
  });

  it('disambiguates repeated tool_call ids across agents or steps by content index', () => {
    const first = { origin: 'origin-a', items: [{ id: 'rs_a' }] };
    const second = { origin: 'origin-b', items: [{ id: 'rs_b' }] };
    const split = splitProviderItems([
      {
        type: 'tool_call',
        agentId: 'a1',
        tool_call: { id: 'call_0', stepId: 's1', providerItems: first },
      },
      {
        type: 'tool_call',
        agentId: 'a2',
        tool_call: { id: 'call_0', stepId: 's2', providerItems: second },
      },
    ]);
    expect(split?.providerItems).toEqual({
      'tool:0:call_0': first,
      'tool:1:call_0': second,
    });
  });
});
