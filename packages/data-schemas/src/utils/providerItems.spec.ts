import {
  splitProviderItems,
  thinkReplayHash,
  MAX_PROVIDER_ITEMS_CHARS,
  MAX_THINK_REPLAY_CHARS,
} from './providerItems';

const items = { origin: 'digest', items: [{ id: 'rs_1', encrypted_content: 'opaque' }] };

describe('splitProviderItems', () => {
  it('returns nothing when no part carries items, or the content is not a list', () => {
    expect(
      splitProviderItems([{ type: 'tool_call', tool_call: { id: 'call_1' } }]),
    ).toBeUndefined();
    expect(splitProviderItems('text')).toBeUndefined();
    expect(splitProviderItems(undefined)).toBeUndefined();
    expect(splitProviderItems([null])).toBeUndefined();
  });

  it('copies no content that carries no items', () => {
    const content = [
      { type: 'text', text: 'a' },
      { type: 'tool_call', tool_call: { id: 'call_1' } },
    ];
    const map = jest.spyOn(Array.prototype, 'map');
    const split = splitProviderItems(content);
    const copies = map.mock.calls.length;
    map.mockRestore();
    expect(split).toBeUndefined();
    expect(copies).toBe(0);
  });

  it('drops items of a tool call without an id instead of keeping them in the content', () => {
    const split = splitProviderItems([{ type: 'tool_call', tool_call: { providerItems: items } }]);
    expect(split).toEqual({ content: [{ type: 'tool_call', tool_call: {} }] });
  });
});

describe('splitProviderItems with signed reasoning', () => {
  const replay = {
    anthropic: {
      model: 'claude-test',
      blocks: [{ type: 'thinking', thinking: '', signature: 'SIG' }],
    },
  };

  it('moves the replay of each think part out of the content, keyed by index, with a hash of its text', () => {
    const content = [
      { type: 'think', think: 'first', provider_replay: replay },
      { type: 'text', text: 'hi' },
      { type: 'tool_call', tool_call: { id: 'call_1', providerItems: items } },
      { type: 'think', think: '', provider_replay: replay },
    ];
    const split = splitProviderItems(content);
    expect(split?.providerItems).toEqual({
      'think:0': { hash: thinkReplayHash('first'), replay },
      call_1: items,
      'think:3': { hash: thinkReplayHash(''), replay },
    });
    expect(JSON.stringify(split?.content)).not.toContain('SIG');
    expect(split?.content[0]).toEqual({ type: 'think', think: 'first' });
    expect(content[0]).toHaveProperty('provider_replay');
  });

  it('sizes the kept reasoning once, not per part', () => {
    const content = [1, 2, 3].map((n) => ({
      type: 'think',
      think: `${n}`,
      provider_replay: replay,
    }));
    const stringify = jest.spyOn(JSON, 'stringify');
    splitProviderItems(content);
    const calls = stringify.mock.calls.length;
    stringify.mockRestore();
    expect(calls).toBe(2);
  });

  it('keeps the marker of a part whose blocks the run withdrew, so a restore can tell it from a lost one', () => {
    const withdrawn = { invalidated: true };
    const split = splitProviderItems([
      { type: 'think', think: 'first', provider_replay: replay },
      { type: 'think', think: 'second', provider_replay: withdrawn },
    ]);
    expect(split?.providerItems?.['think:1']).toEqual({
      hash: thinkReplayHash('second'),
      replay: withdrawn,
    });
  });

  it('keeps no replay of a message over the size cap, deterministically', () => {
    const big = {
      anthropic: {
        model: 'claude-test',
        blocks: [{ type: 'redacted_thinking', data: 'x'.repeat(MAX_THINK_REPLAY_CHARS) }],
      },
    };
    const split = splitProviderItems([
      { type: 'think', think: '', provider_replay: replay },
      { type: 'think', think: '', provider_replay: big },
    ]);
    expect(split?.providerItems).toBeUndefined();
    expect(JSON.stringify(split?.content)).not.toContain('SIG');
  });

  it('keeps no items of a message over the size cap, and still strips them from the content', () => {
    const big = {
      origin: 'digest',
      items: [{ encrypted_content: 'x'.repeat(MAX_PROVIDER_ITEMS_CHARS) }],
    };
    const split = splitProviderItems([
      { type: 'tool_call', tool_call: { id: 'call_1', providerItems: items } },
      { type: 'tool_call', tool_call: { id: 'call_2', providerItems: big } },
    ]);
    expect(split).toEqual({
      content: [
        { type: 'tool_call', tool_call: { id: 'call_1' } },
        { type: 'tool_call', tool_call: { id: 'call_2' } },
      ],
    });
  });
});
