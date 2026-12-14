import { createMissionMarkdownLoader } from './artifact';

const conversationId = 'convo-1';
const ownerId = 'user-a';

function makeStore(
  messages: Array<{ content?: Array<{ type?: string; text?: string }>; text?: string }>,
) {
  return {
    getMessages: jest.fn(async () => messages),
  };
}

describe('createMissionMarkdownLoader', () => {
  it('loads the exact body of the current mission-plan artifact', async () => {
    const store = makeStore([
      {
        content: [
          {
            type: 'think',
            text: ':::artifact{identifier="mission-plan"} is mentioned only in reasoning',
          },
        ],
      },
      {
        content: [
          {
            type: 'text',
            text: ':::artifact{identifier="other" type="text/markdown" title="Other"}\nignore\n:::\n:::artifact{identifier="mission-plan" type="text/markdown" title="Plan"}\n````\n# Exact plan\n\nPreserve this body.\n````\n:::',
          },
        ],
      },
    ]);
    const load = createMissionMarkdownLoader({ store, conversationId, ownerId });

    await expect(load?.()).resolves.toBe('# Exact plan\n\nPreserve this body.');
    expect(store.getMessages).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId, user: ownerId }),
      'content text createdAt',
      { sort: { createdAt: -1 } },
    );
  });

  it('supports legacy text messages and returns no match without a mission artifact', async () => {
    const store = makeStore([
      {
        text: ':::artifact{identifier="mission-plan" type="text/markdown" title="Plan"}\n## Legacy\n:::',
      },
    ]);
    await expect(createMissionMarkdownLoader({ store, conversationId, ownerId })?.()).resolves.toBe(
      '## Legacy\n',
    );

    store.getMessages.mockResolvedValueOnce([
      { text: ':::artifact{identifier="other" type="text/markdown"}\nno match\n:::' },
    ]);
    await expect(createMissionMarkdownLoader({ store, conversationId, ownerId })?.()).resolves.toBe(
      undefined,
    );
  });

  it('does not read history without a conversation ID', async () => {
    const store = makeStore([]);
    expect(createMissionMarkdownLoader({ store, ownerId })).toBeUndefined();
    expect(store.getMessages).not.toHaveBeenCalled();
  });
});
