import { Constants, ContentTypes, EModelEndpoint } from 'librechat-data-provider';

import type {
  ChatGptMapping,
  ChatGptCitation,
  ChatGptMappingNode,
  ChatGptExportContent,
} from './chatgpt';
import {
  buildChatGptConversation,
  createChatGptLineage,
  formatChatGptMessageText,
  isHiddenChatGptMessage,
  linkChatGptCitations,
  pruneEmptyMessages,
} from './chatgpt';

const node = (
  parent: string | null,
  role: string,
  contentType: string,
  extra: ChatGptExportContent = {},
): ChatGptMappingNode => ({
  parent,
  message: { author: { role }, content: { content_type: contentType, ...extra } },
});

/** Export ids map to imported ids with an `imported-` prefix. */
const importedIds = (mapping: ChatGptMapping): Map<string, string> =>
  new Map(
    Object.entries(mapping)
      .filter(([, entry]) => entry?.message?.content?.content_type)
      .map(([id]) => [id, `imported-${id}`]),
  );

const webpage = (start_ix: number, end_ix: number, title: string): ChatGptCitation => ({
  start_ix,
  end_ix,
  metadata: { type: 'webpage', title, url: `https://example.com/${title}` },
});

describe('createChatGptLineage', () => {
  describe('findValidParent', () => {
    it('passes over system, reasoning-recap and thoughts ancestors', () => {
      const mapping: ChatGptMapping = {
        user: node(null, 'user', 'text'),
        system: node('user', 'system', 'text'),
        thoughts: node('system', 'assistant', 'thoughts'),
        recap: node('thoughts', 'assistant', 'reasoning_recap'),
      };
      const lineage = createChatGptLineage(mapping, importedIds(mapping));

      expect(lineage.findValidParent('recap')).toBe('imported-user');
      expect(lineage.findValidParent('system')).toBe('imported-user');
      expect(lineage.findValidParent('user')).toBe('imported-user');
    });

    it('roots a message whose ancestry is missing, empty or unmapped', () => {
      const mapping: ChatGptMapping = {
        empty: { parent: null, message: null },
        system: node('empty', 'system', 'text'),
        untyped: { parent: null, message: { author: { role: 'user' }, content: {} } },
      };
      const lineage = createChatGptLineage(mapping, importedIds(mapping));

      expect(lineage.findValidParent(undefined)).toBe(Constants.NO_PARENT);
      expect(lineage.findValidParent('absent')).toBe(Constants.NO_PARENT);
      expect(lineage.findValidParent('system')).toBe(Constants.NO_PARENT);
      expect(lineage.findValidParent('untyped')).toBe(Constants.NO_PARENT);
    });

    it('roots a message whose passed-over ancestors form a cycle, from any entry point', () => {
      const mapping: ChatGptMapping = {
        a: node('b', 'system', 'text'),
        b: node('a', 'system', 'text'),
      };
      const lineage = createChatGptLineage(mapping, importedIds(mapping));

      expect(lineage.findValidParent('a')).toBe(Constants.NO_PARENT);
      expect(lineage.findValidParent('b')).toBe(Constants.NO_PARENT);
    });

    it('resolves many descendants of one long run of system messages', () => {
      const depth = 20_000;
      const mapping: Record<string, ChatGptMappingNode> = { root: node(null, 'user', 'text') };
      for (let i = 0; i < depth; i++) {
        mapping[`s${i}`] = node(i === 0 ? 'root' : `s${i - 1}`, 'system', 'text');
      }
      const lineage = createChatGptLineage(mapping, importedIds(mapping));

      const parents = new Set<string>();
      const startedAt = performance.now();
      for (let i = 0; i < depth; i++) {
        parents.add(lineage.findValidParent(`s${depth - 1}`));
      }
      const elapsedMs = performance.now() - startedAt;

      expect(elapsedMs).toBeLessThan(1000);
      expect([...parents]).toEqual(['imported-root']);
    });
  });

  describe('findThinkingContent', () => {
    it('reads thoughts through reasoning recaps', () => {
      const mapping: ChatGptMapping = {
        thoughts: node(null, 'assistant', 'thoughts', {
          thoughts: [{ content: 'first' }, { summary: 'second' }, { content: '' }],
        }),
        recap: node('thoughts', 'assistant', 'reasoning_recap'),
      };
      const lineage = createChatGptLineage(mapping, importedIds(mapping));

      expect(lineage.findThinkingContent('recap')).toEqual([
        { type: ContentTypes.THINK, think: 'first\n\nsecond' },
      ]);
    });

    it('returns a separate part for each response sharing the same thoughts', () => {
      const mapping: ChatGptMapping = {
        thoughts: node(null, 'assistant', 'thoughts', { thoughts: [{ content: 'shared' }] }),
      };
      const lineage = createChatGptLineage(mapping, importedIds(mapping));

      const first = lineage.findThinkingContent('thoughts');
      const second = lineage.findThinkingContent('thoughts');
      expect(second).toEqual(first);
      expect(second[0]).not.toBe(first[0]);
    });

    it('returns nothing for other ancestors, malformed thoughts and recap cycles', () => {
      const mapping: ChatGptMapping = {
        text: node(null, 'user', 'text'),
        malformed: node(null, 'assistant', 'thoughts', { thoughts: null }),
        a: node('b', 'assistant', 'reasoning_recap'),
        b: node('a', 'assistant', 'reasoning_recap'),
      };
      const lineage = createChatGptLineage(mapping, importedIds(mapping));

      expect(lineage.findThinkingContent('text')).toEqual([]);
      expect(lineage.findThinkingContent('malformed')).toEqual([]);
      expect(lineage.findThinkingContent('a')).toEqual([]);
      expect(lineage.findThinkingContent(null)).toEqual([]);
    });

    it('follows a recap run deeper than the call stack', () => {
      const depth = 100_000;
      const mapping: Record<string, ChatGptMappingNode> = {
        thoughts: node(null, 'assistant', 'thoughts', { thoughts: [{ content: 'deep' }] }),
      };
      for (let i = 0; i < depth; i++) {
        mapping[`r${i}`] = node(i === 0 ? 'thoughts' : `r${i - 1}`, 'assistant', 'reasoning_recap');
      }
      const lineage = createChatGptLineage(mapping, importedIds(mapping));

      expect(lineage.findThinkingContent(`r${depth - 1}`)).toEqual([
        { type: ContentTypes.THINK, think: 'deep' },
      ]);
      const startedAt = performance.now();
      for (let i = 0; i < 1000; i++) {
        lineage.findThinkingContent(`r${depth - 1}`);
      }
      expect(performance.now() - startedAt).toBeLessThan(1000);
    });

    it('collects reasoning across tool calls, multiple reasoning blocks, and branches without losing or duplicating thoughts', () => {
      const mapping: ChatGptMapping = {
        root: { parent: null, message: null },
        u1: node('root', 'user', 'text', { parts: ['Run calculations'] }),
        th1: node('u1', 'assistant', 'thoughts', { thoughts: [{ content: 'Plan step 1' }] }),
        recap1: node('th1', 'assistant', 'reasoning_recap'),
        tool1: {
          parent: 'recap1',
          message: {
            author: { role: 'assistant' },
            recipient: 'python',
            content: { content_type: 'code', text: '1+1' },
          },
        },
        exec1: node('tool1', 'tool', 'execution_output', { text: '2' }),
        tool2: {
          parent: 'exec1',
          message: {
            author: { role: 'assistant' },
            recipient: 'web',
            content: { content_type: 'code', text: 'search()' },
          },
        },
        exec2: node('tool2', 'tool', 'execution_output', { text: 'ok' }),
        th2: node('exec2', 'assistant', 'thoughts', { thoughts: [{ summary: 'Plan step 2' }] }),
        recap2: node('th2', 'assistant', 'reasoning_recap'),
        a1: {
          parent: 'recap2',
          message: {
            author: { role: 'assistant' },
            recipient: 'all',
            content: { content_type: 'text', parts: ['Answer A'] },
          },
        },
        // Branch diverging after exec2 with its own second reasoning block
        th2b: node('exec2', 'assistant', 'thoughts', { thoughts: [{ content: 'Alt step 2' }] }),
        a1b: {
          parent: 'th2b',
          message: {
            author: { role: 'assistant' },
            recipient: 'all',
            content: { content_type: 'text', parts: ['Answer B'] },
          },
        },
        // Second turn after a1 must not inherit a1's reasoning
        u2: node('a1', 'user', 'text', { parts: ['Follow up'] }),
        th3: node('u2', 'assistant', 'thoughts', { thoughts: [{ content: 'Turn 2 thought' }] }),
        a2: {
          parent: 'th3',
          message: {
            author: { role: 'assistant' },
            recipient: 'all',
            content: { content_type: 'text', parts: ['Answer 2'] },
          },
        },
        // Unanswered reasoning followed by a new user turn must not leak into the next turn
        thOrphan: node('a2', 'assistant', 'thoughts', {
          thoughts: [{ content: 'Abandoned reasoning' }],
        }),
        u3: node('thOrphan', 'user', 'text', { parts: ['New topic'] }),
        a3: {
          parent: 'u3',
          message: {
            author: { role: 'assistant' },
            recipient: 'all',
            content: { content_type: 'text', parts: ['Plain answer'] },
          },
        },
      };

      const built = buildChatGptConversation(
        { title: 'Tool Reasoning', mapping },
        { requestUserId: 'u-1', defaultModel: 'gpt-4o' },
      );

      const byText = new Map(built.messages.map((m) => [m.text, m]));
      expect(byText.get('Answer A')?.content).toEqual([
        { type: ContentTypes.THINK, think: 'Plan step 1\n\nPlan step 2' },
        { type: 'text', text: 'Answer A' },
      ]);
      expect(byText.get('Answer B')?.content).toEqual([
        { type: ContentTypes.THINK, think: 'Plan step 1\n\nAlt step 2' },
        { type: 'text', text: 'Answer B' },
      ]);
      expect(byText.get('Answer 2')?.content).toEqual([
        { type: ContentTypes.THINK, think: 'Turn 2 thought' },
        { type: 'text', text: 'Answer 2' },
      ]);
      expect(byText.get('Plain answer')?.content).toBeUndefined();
    });

    it('preserves reasoning when only tool calls sit between thoughts and the answer, and drops unanswered reasoning', () => {
      const withTool = buildChatGptConversation(
        {
          title: 'Single thought before tool',
          mapping: {
            root: { parent: null, message: null },
            u1: node('root', 'user', 'text', { parts: ['Compute'] }),
            th1: node('u1', 'assistant', 'thoughts', {
              thoughts: [{ content: 'Step 1' }, { summary: 'Step 2' }],
            }),
            recap1: node('th1', 'assistant', 'reasoning_recap'),
            tool1: {
              parent: 'recap1',
              message: {
                author: { role: 'assistant' },
                recipient: 'python',
                content: { content_type: 'code', text: 'print(2)' },
              },
            },
            exec1: node('tool1', 'tool', 'execution_output', { text: '2' }),
            a1: {
              parent: 'exec1',
              message: {
                author: { role: 'assistant' },
                recipient: 'all',
                content: { content_type: 'text', parts: ['Result is 2'] },
              },
            },
          },
        },
        { requestUserId: 'u-1', defaultModel: 'gpt-4o' },
      );
      expect(withTool.messages).toHaveLength(2);
      expect(withTool.messages[1].content).toEqual([
        { type: ContentTypes.THINK, think: 'Step 1\n\nStep 2' },
        { type: 'text', text: 'Result is 2' },
      ]);

      const withoutAnswer = buildChatGptConversation(
        {
          title: 'Reasoning without answer',
          mapping: {
            root: { parent: null, message: null },
            th1: node('root', 'assistant', 'thoughts', {
              thoughts: [{ content: 'Only thinking' }],
            }),
            exec1: node('th1', 'tool', 'execution_output', { text: 'done' }),
          },
        },
        { requestUserId: 'u-1', defaultModel: 'gpt-4o' },
      );
      expect(withoutAnswer.messages).toHaveLength(0);
    });
  });
});

describe('linkChatGptCitations', () => {
  const text = 'Intro 【1†a】 middle 【2†b】 end';
  const first = text.indexOf('【1');
  const second = text.indexOf('【2');

  it('replaces adjacent and separated markers in any listed order', () => {
    const citations = [webpage(second, second + 5, 'b'), webpage(first, first + 5, 'a')];

    expect(linkChatGptCitations(text, citations)).toBe(
      'Intro  ([a](https://example.com/a)) middle  ([b](https://example.com/b)) end',
    );
  });

  it('clamps an end index past the text as slice would', () => {
    const tail = 'Tail 【9†z】';
    expect(linkChatGptCitations(tail, [webpage(5, tail.length + 1, 'z')])).toBe(
      'Tail  ([z](https://example.com/z))',
    );
  });

  it('leaves out non-webpage, inverted, fractional, negative and overlapping citations', () => {
    const citations: Array<ChatGptCitation | null> = [
      null,
      { start_ix: first, end_ix: first + 5, metadata: { type: 'file', title: 'f', url: 'u' } },
      webpage(second + 5, second, 'inverted'),
      webpage(first + 0.5, first + 5, 'fractional'),
      webpage(-3, 2, 'negative'),
      webpage(second, second + 5, 'b'),
      webpage(second - 2, second + 1, 'overlap'),
    ];

    expect(linkChatGptCitations(text, citations)).toBe(
      'Intro 【1†a】 middle  ([b](https://example.com/b)) end',
    );
  });

  it('returns the text unchanged when there is nothing to link', () => {
    expect(linkChatGptCitations(text, undefined)).toBe(text);
    expect(linkChatGptCitations(text, [])).toBe(text);
    expect(linkChatGptCitations('', [webpage(0, 1, 'a')])).toBe('');
  });

  it('links tens of thousands of citations in one message', () => {
    const count = 20_000;
    const marker = '【†】';
    const body = `${'word '.repeat(19)}${marker}`.repeat(count);
    const span = body.length / count;
    const citations = Array.from({ length: count }, (_, index) =>
      webpage((index + 1) * span - marker.length, (index + 1) * span, 's'),
    );

    const startedAt = performance.now();
    const linked = linkChatGptCitations(body, citations);
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(1000);
    expect(linked).not.toContain(marker);
    expect(linked.split(' ([s](https://example.com/s))')).toHaveLength(count + 1);
  });
});

describe('ChatGPT visibility, formatting and conversation building', () => {
  it('classifies non-visible roles, hidden flags, tool recipients and internal content types as hidden', () => {
    expect(
      isHiddenChatGptMessage({ author: { role: 'system' }, content: { content_type: 'text' } }),
    ).toBe(true);
    expect(
      isHiddenChatGptMessage({ author: { role: 'tool' }, content: { content_type: 'text' } }),
    ).toBe(true);
    expect(
      isHiddenChatGptMessage({
        author: { role: 'user' },
        content: { content_type: 'user_editable_context' },
        metadata: { is_visually_hidden_from_conversation: true },
      }),
    ).toBe(true);
    expect(
      isHiddenChatGptMessage({
        author: { role: 'assistant' },
        content: { content_type: 'code', text: 'search()' },
        recipient: 'browser',
      }),
    ).toBe(true);
    expect(
      isHiddenChatGptMessage({
        author: { role: 'assistant' },
        content: { content_type: 'execution_output', text: '42' },
        recipient: 'all',
      }),
    ).toBe(true);
    expect(
      isHiddenChatGptMessage({
        author: { role: 'assistant' },
        content: { content_type: 'text', parts: ['Hello'] },
        recipient: 'all',
      }),
    ).toBe(false);
    expect(
      isHiddenChatGptMessage({
        author: { role: 'assistant' },
        content: { content_type: 'text', parts: ['Synthetic fixture without recipient'] },
      }),
    ).toBe(false);
  });

  it('extracts visible text from multimodal parts without dumping asset pointers or unknown objects as JSON', () => {
    expect(
      formatChatGptMessageText({
        author: { role: 'user' },
        content: {
          content_type: 'multimodal_text',
          parts: [
            { content_type: 'image_asset_pointer', asset_pointer: 'file-service://file-1' },
            'What is in this diagram?',
            { content_type: 'audio_transcription', text: 'Focus on the top box.' },
          ],
        },
      }),
    ).toBe('What is in this diagram? Focus on the top box.');

    expect(
      formatChatGptMessageText({
        author: { role: 'user' },
        content: {
          content_type: 'multimodal_text',
          parts: [{ content_type: 'image_asset_pointer', asset_pointer: 'file-service://file-1' }],
        },
      }),
    ).toBe('');

    expect(
      formatChatGptMessageText({
        author: { role: 'assistant' },
        content: { content_type: 'unknown_widget' },
      }),
    ).toBe('');
  });

  it('honors default_model_slug, configuredModels boundaries, safe title/date normalization, and assetNodeIds', () => {
    const conv = {
      title: { invalid: 'object-title' },
      create_time: 'not-a-number',
      default_model_slug: 'gpt-5-thinking',
      mapping: {
        root: { message: null, parent: null },
        img: {
          parent: 'root',
          message: {
            author: { role: 'user' },
            create_time: 'bad',
            content: {
              content_type: 'multimodal_text',
              parts: [{ content_type: 'image_asset_pointer', asset_pointer: 'file-service://f1' }],
            },
            recipient: 'all',
          },
        },
        reply: {
          parent: 'img',
          message: {
            author: { role: 'assistant' },
            create_time: 1756000010,
            content: { content_type: 'text', parts: ['Looks good.'] },
            recipient: 'all',
          },
        },
      },
    };

    const unrestricted = buildChatGptConversation(conv, {
      requestUserId: 'u1',
      defaultModel: 'gpt-4o-mini',
      endpoint: EModelEndpoint.openAI,
      assetNodeIds: new Set(['img']),
    });
    expect(unrestricted.title).toBeUndefined();
    expect(unrestricted.conversationModel).toBe('gpt-5-thinking');
    expect(unrestricted.messages).toHaveLength(2);
    expect(Number.isFinite(unrestricted.messages[0].createdAt.getTime())).toBe(true);
    expect(unrestricted.messages[1].parentMessageId).toBe(unrestricted.messages[0].messageId);
    expect(unrestricted.messages[1].model).toBe('gpt-5-thinking');

    const restricted = buildChatGptConversation(conv, {
      requestUserId: 'u1',
      defaultModel: 'claude-sonnet-4',
      endpoint: EModelEndpoint.anthropic,
      configuredModels: ['claude-sonnet-4'],
    });
    expect(restricted.conversationModel).toBeUndefined();
    expect(restricted.messages).toHaveLength(1);
    expect(restricted.messages[0].endpoint).toBe(EModelEndpoint.anthropic);
    expect(restricted.messages[0].parentMessageId).toBe(Constants.NO_PARENT);
  });

  it('does not attach abandoned reasoning across a skipped image-only user turn', () => {
    const conv = {
      title: 'Abandoned thinking before image turn',
      mapping: {
        root: { message: null, parent: null },
        u1: {
          parent: 'root',
          message: {
            author: { role: 'user' },
            content: { content_type: 'text', parts: ['First prompt'] },
            recipient: 'all',
          },
        },
        th1: {
          parent: 'u1',
          message: {
            author: { role: 'assistant' },
            content: { content_type: 'thoughts', thoughts: [{ content: 'Abandoned reasoning' }] },
            recipient: 'all',
          },
        },
        u2: {
          parent: 'th1',
          message: {
            author: { role: 'user' },
            content: {
              content_type: 'multimodal_text',
              parts: [{ content_type: 'image_asset_pointer', asset_pointer: 'file-service://f2' }],
            },
            recipient: 'all',
          },
        },
        a2: {
          parent: 'u2',
          message: {
            author: { role: 'assistant' },
            content: { content_type: 'text', parts: ['Answer to second turn'] },
            recipient: 'all',
          },
        },
      },
    };

    const built = buildChatGptConversation(conv, {
      requestUserId: 'u1',
      defaultModel: 'gpt-4o-mini',
      endpoint: EModelEndpoint.openAI,
    });
    expect(built.messages).toHaveLength(2);
    expect(built.messages[1].text).toBe('Answer to second turn');
    expect(built.messages[1].content).toBeUndefined();
  });

  it('prunes empty messages after failed attachment resolution and re-parents children', () => {
    const pruned = pruneEmptyMessages([
      { messageId: 'm1', parentMessageId: Constants.NO_PARENT, text: 'First' },
      { messageId: 'm2', parentMessageId: 'm1', text: '' },
      { messageId: 'm3', parentMessageId: 'm2', text: 'Reply' },
    ]);
    expect(pruned).toEqual([
      { messageId: 'm1', parentMessageId: Constants.NO_PARENT, text: 'First' },
      { messageId: 'm3', parentMessageId: 'm1', text: 'Reply' },
    ]);
  });
});
