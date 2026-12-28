import { Tokenizer as AiTokenizer } from 'ai-tokenizer';
import { AIMessage, HumanMessage, SystemMessage } from '@librechat/agents/langchain/messages';
import { ContentTypes, DEFAULT_MAX_RETAINED_TOOL_COUNT_CHARS } from 'librechat-data-provider';
import {
  Providers,
  TitleMethod,
  StandardGraph,
  IMAGE_TOKEN_SAFETY_MARGIN,
} from '@librechat/agents';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { TMessage } from 'librechat-data-provider';
import type { LCTool } from '@librechat/agents';
import type { FormattedMessageWithContent } from './client';
import type { EncodingName } from '~/utils/tokenizer';
import type { ServerRequest } from '~/types';
import {
  collectToolCallIds,
  countRetainedToolTokens,
  createCachedTokenCounter,
  countFormattedMessageTokens,
  payloadParser,
  prepareTitleClientOptions,
  prependQuotes,
  prependFileContext,
  applyAttachmentOnlyText,
} from './client';
import { ATTACHMENT_ONLY_TEXT } from '~/files/context';
import Tokenizer from '~/utils/tokenizer';

describe('countFormattedMessageTokens media blocks', () => {
  const text = { type: 'text', text: 'Read the attachment.' };
  const added = (block: Record<string, unknown>, encoding: EncodingName = 'o200k_base') =>
    countFormattedMessageTokens({ role: 'user', content: [text, block] }, encoding) -
    countFormattedMessageTokens({ role: 'user', content: [text] }, encoding);

  it('counts an inline Google PDF by its estimated page count', () => {
    const small = added({ type: 'media', mimeType: 'application/pdf', data: 'A'.repeat(75_000) });
    const large = added({
      type: 'media',
      mimeType: 'application/pdf',
      data: 'A'.repeat(10_000_000),
    });
    expect(small).toBeGreaterThan(0);
    expect(large).toBeGreaterThan(190_000);
    expect(
      added({ type: 'media', mimeType: 'application/pdf', data: 'A'.repeat(75_000) }, 'claude'),
    ).toBeGreaterThan(small);
  });

  it('counts PDF, audio and video references that carry no inline data', () => {
    for (const mimeType of ['application/pdf', 'audio/mpeg', 'video/mp4']) {
      expect(added({ type: 'media', mimeType, fileUri: 'gs://bucket/file' })).toBeGreaterThan(0);
    }
  });

  it('counts inline audio and video by size', () => {
    const audio = added({ type: 'media', mimeType: 'audio/wav', data: 'A'.repeat(1_000_000) });
    const video = added({ type: 'media', mimeType: 'video/mp4', data: 'A'.repeat(10_000_000) });
    expect(audio).toBeGreaterThan(added({ type: 'media', mimeType: 'audio/wav', data: 'AAAA' }));
    expect(video).toBeGreaterThan(added({ type: 'media', mimeType: 'video/mp4', data: 'AAAA' }));
  });

  it('counts inline images and unknown media types', () => {
    expect(added({ type: 'media', mimeType: 'image/png', data: 'AAAA' })).toBeGreaterThan(0);
    expect(added({ type: 'media', mimeType: 'text/csv', data: 'AAAA' })).toBeGreaterThan(0);
  });

  /** The parts the audio and video encoders build for OpenRouter and custom endpoints. */
  const base64 = (megabytes: number) => Buffer.alloc(megabytes * 1024 * 1024, 7).toString('base64');
  const inputAudio = (data?: string) => ({
    type: 'input_audio',
    input_audio: { data, format: 'mp3' },
  });
  const videoUrl = (url: string) => ({ type: 'video_url', video_url: { url } });
  const encodings: EncodingName[] = ['o200k_base', 'claude'];

  it.each(encodings)('counts OpenAI-compatible audio like Gemini media with %s', (encoding) => {
    const data = base64(2);
    const audio = added(inputAudio(data), encoding);

    expect(audio).toBe(added({ type: 'media', mimeType: 'audio/mpeg', data }, encoding));
    expect(audio).toBeGreaterThan(4000);
  });

  it.each(encodings)('counts an OpenAI-compatible video like Gemini media with %s', (encoding) => {
    const data = base64(10);
    const video = added(videoUrl(`data:video/mp4;base64,${data}`), encoding);

    expect(video).toBe(added({ type: 'media', mimeType: 'video/mp4', data }, encoding));
    expect(video).toBeGreaterThan(10_000);
  });

  it('counts a remote video link and audio without data at the duration fallback', () => {
    const remote = 'https://cdn.example.com/clip.mp4';

    expect(added(videoUrl(remote))).toBe(
      added({ type: 'media', mimeType: 'video/mp4', fileUri: remote }),
    );
    expect(added(inputAudio())).toBe(
      added({ type: 'media', mimeType: 'audio/mpeg', fileUri: 'gs://bucket/call.mp3' }),
    );
    expect(added({ type: 'input_audio', input_audio: null })).toBe(added(inputAudio()));
    expect(added({ type: 'video_url', video_url: {} })).toBe(added(videoUrl(remote)));
  });

  it.each(encodings)(
    'adds what the run token counter adds for the same part with %s',
    async (encoding) => {
      const counter = await createCachedTokenCounter(encoding);
      const runAdded = (block: { type: string }) =>
        counter(new HumanMessage({ content: [text, block] })) -
        counter(new HumanMessage({ content: [text] }));
      const video = `data:video/mp4;base64,${base64(10)}`;
      const pdf = 'A'.repeat(150_000);
      const file_data = `data:application/pdf;base64,${pdf}`;
      const blocks = [
        { type: 'input_file', filename: 'report.pdf', file_data },
        { type: 'input_file', filename: 'report.pdf', file_data: pdf },
        { type: 'input_file', file_id: 'file-123' },
        { type: 'input_image', file_id: 'file-123' },
        { type: 'input_file', file_url: 'https://example.com/report.pdf' },
        { type: 'input_file', file_data: 'data:text/plain;base64,SGVsbG8=' },
        { type: 'file', file: { filename: 'report.pdf', file_data } },
        { type: 'file', source_type: 'base64', mime_type: 'application/pdf', data: pdf },
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf } },
        { type: 'document', source: { type: 'text', data: 'Hello' } },
        { type: 'media', mimeType: 'application/pdf', data: pdf },
        { type: 'media', mimeType: 'application/pdf', fileUri: 'gs://bucket/pdf' },
        { type: 'media', mimeType: 'image/png', data: 'AAAA' },
        { type: 'text', text: 'File: "ledger.csv"\n\n' + '7,Zoë,12.50\n'.repeat(4000) },
        { type: 'media', mimeType: 'text/plain', data: 'SGVsbG8=' },
        { type: 'media', mimeType: 'audio/mpeg', data: pdf },
        { type: 'media', mimeType: 'video/mp4', fileUri: 'gs://bucket/video' },
        { type: 'image_url', image_url: { url: 'https://example.com/image.png' } },
        { type: 'image_url', image_url: 'data:image/png;base64,AAAA' },
        { type: 'image_url', inlineData: { mimeType: 'image/png', data: 'AAAA' } },
        { type: 'image', source: { type: 'base64', data: 'AAAA' } },
        { type: 'image_file', image_file: { file_id: 'file-123' } },
        inputAudio(base64(2)),
        videoUrl(video),
        { type: 'video_url', video_url: video },
        videoUrl('https://cdn.example.com/clip.mp4'),
      ];

      for (const block of blocks) {
        const expected = runAdded(block);
        expect(expected).toBeGreaterThan(0);
        expect(added(block, encoding)).toBe(expected);
      }
    },
  );

  it('prunes an earlier OpenRouter recording that no longer fits the context window', async () => {
    const recording = [{ type: 'text', text: 'Transcribe this call.' }, inputAudio(base64(2))];
    const reply = 'The caller asks about an unpaid invoice.';
    const question = 'Which invoice was it?';
    const history = [
      { role: 'user', content: recording },
      { role: 'assistant', content: reply },
      { role: 'user', content: question },
    ];
    const graph = new StandardGraph({
      runId: 'pruned-openrouter-audio',
      agents: [
        {
          agentId: 'primary',
          provider: Providers.OPENROUTER,
          maxContextTokens: 3000,
          summarizationEnabled: false,
        },
      ],
      tokenCounter: await createCachedTokenCounter('o200k_base'),
      indexTokenCountMap: Object.fromEntries(
        history.map((message, index) => [
          index,
          countFormattedMessageTokens(message, 'o200k_base'),
        ]),
      ),
    });
    graph.overrideTestModel(['Invoice 42.']);
    const sent: BaseMessage[] = [];
    await graph.createAgentNode('primary').invoke(
      {
        messages: [
          new HumanMessage({ content: recording }),
          new AIMessage(reply),
          new HumanMessage(question),
        ],
      },
      {
        configurable: { thread_id: graph.runId },
        recursionLimit: 12,
        callbacks: [{ handleChatModelStart: (_llm, batches) => sent.push(...batches.flat()) }],
      },
    );

    const sentAudio = sent.some(
      (message) =>
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === 'input_audio'),
    );
    expect(sent.length).toBeGreaterThan(0);
    expect(sentAudio).toBe(false);
    expect(sent[sent.length - 1]?.content).toBe(question);
  });

  it('rejects an OpenRouter recording larger than the context window before invoking the model', async () => {
    const content = [text, videoUrl(`data:video/mp4;base64,${base64(10)}`)];
    const graph = new StandardGraph({
      runId: 'oversized-openrouter-video',
      agents: [
        {
          agentId: 'primary',
          provider: Providers.OPENROUTER,
          maxContextTokens: 8000,
          summarizationEnabled: false,
        },
      ],
      tokenCounter: await createCachedTokenCounter('o200k_base'),
      indexTokenCountMap: {
        0: countFormattedMessageTokens({ role: 'user', content }, 'o200k_base'),
      },
    });
    graph.overrideTestModel(['should not be called']);
    await expect(
      graph
        .createAgentNode('primary')
        .invoke(
          { messages: [new HumanMessage({ content })] },
          { configurable: { thread_id: graph.runId }, recursionLimit: 12 },
        ),
    ).rejects.toThrow('empty_messages');
  });

  it('counts a base64 text document by its decoded text, not its base64', async () => {
    const csv = 'id,name,amount\n'.concat('7,Zoë,12.50\n'.repeat(4000));
    const block = {
      type: 'file',
      source_type: 'base64',
      mime_type: 'text/csv',
      data: Buffer.from(csv).toString('base64'),
      metadata: { name: 'ledger_csv' },
    };
    const counter = await createCachedTokenCounter('o200k_base');
    const decoded = counter(new HumanMessage(csv)) - counter(new HumanMessage(''));

    expect(added(block)).toBe(Math.ceil(decoded * IMAGE_TOKEN_SAFETY_MARGIN));
  });

  it('counts a base64 binary document by its decoded size', () => {
    const bytes = 400_000;
    const block = {
      type: 'file',
      source_type: 'base64',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data: Buffer.alloc(bytes, 7).toString('base64'),
      metadata: { name: 'report_docx' },
    };

    const decoded = Math.ceil(bytes / 4);
    expect(added(block)).toBe(Math.ceil(decoded * IMAGE_TOKEN_SAFETY_MARGIN));
    expect(added(block)).toBeGreaterThanOrEqual(bytes / 4);
  });

  it.each([Providers.GOOGLE, Providers.OPENAI])(
    'rejects an oversized %s PDF before invoking the model',
    async (provider) => {
      const data = 'A'.repeat(10_000_000);
      const pdf =
        provider === Providers.GOOGLE
          ? { type: 'media', mimeType: 'application/pdf', data }
          : {
              type: 'input_file',
              filename: 'report.pdf',
              file_data: `data:application/pdf;base64,${data}`,
            };
      const content = [text, pdf];
      const graph = new StandardGraph({
        runId: 'oversized-native-pdf',
        agents: [
          {
            agentId: 'primary',
            provider,
            maxContextTokens: 190_000,
            summarizationEnabled: false,
          },
        ],
        tokenCounter: await createCachedTokenCounter('o200k_base'),
        indexTokenCountMap: {
          0: countFormattedMessageTokens({ role: 'user', content }, 'o200k_base'),
        },
      });
      graph.overrideTestModel(['should not be called']);
      await expect(
        graph
          .createAgentNode('primary')
          .invoke(
            { messages: [new HumanMessage({ content })] },
            { configurable: { thread_id: graph.runId }, recursionLimit: 12 },
          ),
      ).rejects.toThrow('empty_messages');
    },
  );
});

describe('createCachedTokenCounter', () => {
  const encodings: EncodingName[] = ['o200k_base', 'claude'];

  it.each(encodings)('counts SDK-sized slices accurately with %s', async (encoding) => {
    const counter = await createCachedTokenCounter(encoding);
    const text = 'word '.repeat(3277).slice(0, 16384);
    const exact = Tokenizer.countExactTokens(text, encoding)!;
    const expected = encoding === 'claude' ? Math.ceil(exact * 1.1) : exact;
    expect(counter(new SystemMessage(text))).toBeGreaterThanOrEqual(expected * 0.99);
    expect(counter(new SystemMessage(text))).toBeLessThan(expected * 1.02);
  });

  it.each([false, true])(
    'sends fitting instructions with summarization=%s',
    async (summarizationEnabled) => {
      const graph = new StandardGraph({
        runId: `bounded-instructions-${summarizationEnabled}`,
        agents: [
          {
            agentId: 'primary',
            provider: Providers.OPENAI,
            instructions: 'word '.repeat(1024),
            maxContextTokens: 4000,
            summarizationEnabled,
          },
        ],
        tokenCounter: await createCachedTokenCounter('o200k_base'),
      });
      graph.overrideTestModel(['ok']);
      const result = await graph
        .createAgentNode('primary')
        .invoke(
          { messages: [new HumanMessage('Hi')] },
          { configurable: { thread_id: graph.runId }, recursionLimit: 12 },
        );
      expect(result.messages[result.messages.length - 1]?.content).toBe('ok');
      expect(graph.agentContexts.get('primary')?.instructionTokens).toBeLessThan(1100);
    },
  );

  it('sends a fitting 400-tool programmatic prompt with no custom instructions', async () => {
    const tools: LCTool[] = Array.from({ length: 400 }, (_, index) => ({
      name: `lookup_${index}`,
      description:
        'Search the project documents and return matching results with source references. '.repeat(
          16,
        ),
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'The search query to match against project documents.',
          },
          limit: {
            type: 'number',
            description: 'The maximum number of matching documents to return.',
          },
        },
        required: ['query'],
      },
      allowed_callers: ['code_execution'],
    }));
    const graph = new StandardGraph({
      runId: 'bounded-programmatic-instructions',
      agents: [
        {
          agentId: 'primary',
          provider: Providers.ANTHROPIC,
          instructions: '',
          maxContextTokens: 500000,
          toolDefinitions: [
            {
              name: 'run_tools_with_code',
              description: 'Execute code',
              parameters: { type: 'object', properties: { code: { type: 'string' } } },
            },
            ...tools,
          ],
        },
      ],
      tokenCounter: await createCachedTokenCounter('claude'),
    });
    graph.overrideTestModel(['ok']);
    const result = await graph
      .createAgentNode('primary')
      .invoke(
        { messages: [new HumanMessage('Hi')] },
        { configurable: { thread_id: graph.runId }, recursionLimit: 12 },
      );
    expect(result.messages[result.messages.length - 1]?.content).toBe('ok');
    const context = graph.agentContexts.get('primary');
    expect(context?.systemMessageTokens).toBeGreaterThan(100000);
    expect(context?.instructionTokens).toBeLessThan(150000);
  });

  it('still rejects instructions that genuinely exceed the context budget', async () => {
    const graph = new StandardGraph({
      runId: 'oversized-instructions',
      agents: [
        {
          agentId: 'primary',
          provider: Providers.OPENAI,
          instructions: 'word '.repeat(5000),
          maxContextTokens: 4000,
        },
      ],
      tokenCounter: await createCachedTokenCounter('o200k_base'),
    });
    graph.overrideTestModel(['should not be called']);
    await expect(
      graph
        .createAgentNode('primary')
        .invoke(
          { messages: [new HumanMessage('Hi')] },
          { configurable: { thread_id: graph.runId }, recursionLimit: 12 },
        ),
    ).rejects.toThrow('empty_messages');
  });

  it('reuses text when a provider projection rebuilds structured messages', async () => {
    const tokenCounter = await createCachedTokenCounter('o200k_base');
    const count = jest.spyOn(AiTokenizer.prototype, 'encode');
    const text = 'structured context '.repeat(1024);
    try {
      const expected = tokenCounter(new HumanMessage([{ type: 'text', text }]));
      expect(count.mock.calls.length).toBeGreaterThan(0);
      count.mockClear();
      expect(tokenCounter(new HumanMessage([{ type: 'text', text }]))).toBe(expected);
      expect(count).not.toHaveBeenCalled();
      expect(
        tokenCounter(new HumanMessage([{ type: 'text', text: `${text} changed` }])),
      ).toBeGreaterThan(expected);
      expect(count.mock.calls.length).toBeGreaterThan(0);
    } finally {
      count.mockRestore();
    }
  });

  it('retries tokenization after estimating a failed count', async () => {
    const tokenCounter = await createCachedTokenCounter('o200k_base');
    const encode = jest.spyOn(AiTokenizer.prototype, 'encode').mockImplementationOnce(() => {
      throw new Error('encoder failed');
    });
    const text = 'structured context '.repeat(1024);
    const message = () => new HumanMessage([{ type: 'text', text }]);
    try {
      const estimated = tokenCounter(message());
      await Tokenizer.initEncoding('o200k_base');
      const measured = tokenCounter(message());
      expect(measured).toBeLessThan(estimated);
      encode.mockClear();
      expect(tokenCounter(message())).toBe(measured);
      expect(encode).not.toHaveBeenCalled();
    } finally {
      encode.mockRestore();
    }
  });

  it('enables stable-message reuse in the agents runtime', async () => {
    const getTokenCount = jest.spyOn(AiTokenizer.prototype, 'encode');
    try {
      const tokenCounter = await createCachedTokenCounter('o200k_base');
      const graph = new StandardGraph({
        runId: 'token-cache-integration',
        agents: [
          {
            agentId: 'primary',
            provider: Providers.OPENAI,
            instructions: 'Test instructions',
          },
        ],
        tokenCounter,
      });
      const agentContext = graph.agentContexts.get('primary');
      await agentContext?.tokenCalculationPromise;
      getTokenCount.mockClear();
      const message = new HumanMessage('Stable retained context '.repeat(400));

      agentContext?.contextPressureTokenCounts?.count(message);
      const callsAfterFirstCount = getTokenCount.mock.calls.length;
      agentContext?.contextPressureTokenCounts?.count(message);

      expect(callsAfterFirstCount).toBeGreaterThan(0);
      expect(getTokenCount).toHaveBeenCalledTimes(callsAfterFirstCount);
    } finally {
      getTokenCount.mockRestore();
    }
  });
});

describe('countRetainedToolTokens', () => {
  const toolPart = (id: string, name: string, output?: string) => ({
    type: ContentTypes.TOOL_CALL,
    tool_call: { id, name, args: '{"path":"a"}', ...(output != null && { output }) },
  });
  /** Stands in for the run's tokenizer: one token per four characters, so every
   *  expectation below is a plain arithmetic consequence of what was counted. */
  const countExact = (text: string) => Math.ceil(text.length / 4);

  it('counts only the results of calls the snapshot had not seen', () => {
    const contentParts = [
      toolPart('call_1', 'grep', 'x'.repeat(4000)),
      { type: ContentTypes.TEXT, text: 'calling the tool' },
      toolPart('call_2', 'read_file', 'the retained result'),
    ];

    /** The earlier call is already inside the snapshot's own message tokens;
     *  counting it again would double the whole loop. */
    expect(
      countRetainedToolTokens({
        contentParts,
        priorToolCallIds: new Set(['call_1']),
        countExact,
      }),
    ).toBe(countExact('the retained result'));
  });

  it('follows the call ids through a reshaped content array', () => {
    /** Completion unshifts skill cards and can filter hidden sequential output,
     *  so the retained call moves; its id does not. */
    const retained = toolPart('call_2', 'read_file', 'the retained result');
    const reshaped = [
      { type: ContentTypes.TOOL_CALL, tool_call: { id: 'skill_card', name: 'prime' } },
      retained,
    ];
    expect(
      countRetainedToolTokens({
        contentParts: reshaped,
        priorToolCallIds: new Set(['call_1']),
        countExact,
      }),
    ).toBe(countExact('the retained result'));
  });

  it('ignores the model-authored call and everything that is not a tool result', () => {
    /** Name and arguments are output tokens the snapshot's `completedOutputTokens`
     *  already carries, and assistant text is output too. An id-less call cannot be
     *  placed against the boundary at all. */
    const contentParts = [
      toolPart('call_1', 'read_file'),
      { type: ContentTypes.TEXT, text: 'a long assistant explanation of the call' },
      { type: ContentTypes.THINK, think: 'reasoning that never re-enters context' },
      { type: ContentTypes.TOOL_CALL, tool_call: { name: 'read_file', output: 'unplaceable' } },
    ];
    expect(countRetainedToolTokens({ contentParts, priorToolCallIds: new Set(), countExact })).toBe(
      0,
    );
    expect(
      countRetainedToolTokens({ contentParts: undefined, priorToolCallIds: null, countExact }),
    ).toBe(0);
  });

  it('applies the Claude framing correction, matching the counter the snapshot used', () => {
    const contentParts = [toolPart('call_1', 'read_file', 'r'.repeat(500))];
    const base = countRetainedToolTokens({
      contentParts,
      priorToolCallIds: new Set(),
      countExact,
    });
    expect(
      countRetainedToolTokens({
        contentParts,
        priorToolCallIds: new Set(),
        countExact,
        isClaude: true,
      }),
    ).toBe(Math.ceil((base ?? 0) * 1.1));
  });

  it('reports nothing rather than an estimate when a result cannot be counted', () => {
    /** A gauge missing the retained result is better than exact provider figures
     *  with a guess folded in, so one uncountable result withdraws the whole value. */
    expect(
      countRetainedToolTokens({
        contentParts: [
          toolPart('call_1', 'read_file', 'countable'),
          toolPart('call_2', 'grep', 'uncountable'),
        ],
        priorToolCallIds: new Set(),
        countExact: (text) => (text === 'uncountable' ? undefined : countExact(text)),
      }),
    ).toBeUndefined();
  });

  it('withdraws once the turn exhausts its tokenization budget', () => {
    /** Tokenizing costs ~60 ms/MB, so the deployment's ceiling covers the whole
     *  turn: a final call requesting several tools cannot multiply it per result. */
    const counted = jest.fn(countExact);
    expect(
      countRetainedToolTokens({
        contentParts: [
          toolPart('call_1', 'grep', 'ab '.repeat(20)),
          toolPart('call_2', 'read_file', 'cd '.repeat(20)),
        ],
        priorToolCallIds: new Set(),
        countExact: counted,
        maxCountChars: 100,
      }),
    ).toBeUndefined();
    /** It stops at the budget rather than counting the rest for nothing. */
    expect(counted).toHaveBeenCalledTimes(1);
  });

  it('charges a long unbroken run its quadratic merge work, not its length', () => {
    /** 200 KB of whitespace is far under the 8 MiB character ceiling, yet merging it as
     *  one piece blocks the event loop for ~25 s, so the budget must refuse it. */
    const counted = jest.fn(countExact);
    expect(
      countRetainedToolTokens({
        contentParts: [toolPart('call_1', 'web_search', `results${' '.repeat(200_000)}end`)],
        priorToolCallIds: new Set(),
        countExact: counted,
      }),
    ).toBeUndefined();
    expect(counted).not.toHaveBeenCalled();
  });

  it('charges a multi-byte run by its UTF-8 bytes', () => {
    /** 16,000 astral letters are 64,000 bytes in one piece and take ~2 s to merge.
     *  Charged per character they would fit the default ceiling; per byte they do not. */
    const counted = jest.fn(countExact);
    expect(
      countRetainedToolTokens({
        contentParts: [toolPart('call_1', 'read_file', '\u{1D400}'.repeat(16_000))],
        priorToolCallIds: new Set(),
        countExact: counted,
      }),
    ).toBeUndefined();
    expect(counted).not.toHaveBeenCalled();
  });

  it('charges an unbroken digit run quadratically for the Claude encoding only', () => {
    /** o200k splits digits into threes; the Claude encoding merges the whole run. */
    const output = '7'.repeat(200_000);
    const counted = jest.fn(countExact);
    expect(
      countRetainedToolTokens({
        contentParts: [toolPart('call_1', 'read_file', output)],
        priorToolCallIds: new Set(),
        countExact: counted,
        isClaude: true,
      }),
    ).toBeUndefined();
    expect(counted).not.toHaveBeenCalled();
    expect(
      countRetainedToolTokens({
        contentParts: [toolPart('call_1', 'read_file', output)],
        priorToolCallIds: new Set(),
        countExact,
      }),
    ).toBe(countExact(output));
  });

  it('refuses output longer than the remaining budget without scanning it', () => {
    const counted = jest.fn(countExact);
    expect(
      countRetainedToolTokens({
        contentParts: [toolPart('call_1', 'read_file', 'word '.repeat(100))],
        priorToolCallIds: new Set(),
        countExact: counted,
        maxCountChars: 100,
      }),
    ).toBeUndefined();
    expect(counted).not.toHaveBeenCalled();
  });

  it('still counts ordinary text up to the ceiling', () => {
    const output = 'The quick brown fox jumps over the lazy dog. '.repeat(20_000);
    expect(
      countRetainedToolTokens({
        contentParts: [toolPart('call_1', 'read_file', output)],
        priorToolCallIds: new Set(),
        countExact,
      }),
    ).toBe(countExact(output));
  });

  it('defaults the budget to the shipped ceiling', () => {
    const output = 'a'.repeat(1024);
    expect(
      countRetainedToolTokens({
        contentParts: [toolPart('call_1', 'grep', output)],
        priorToolCallIds: new Set(),
        countExact,
      }),
    ).toBe(countExact(output));
    expect(DEFAULT_MAX_RETAINED_TOOL_COUNT_CHARS).toBe(8 * 1024 * 1024);
  });
});

describe('collectToolCallIds', () => {
  it('collects the ids a snapshot has seen and skips everything else', () => {
    expect(
      collectToolCallIds([
        { type: ContentTypes.TOOL_CALL, tool_call: { id: 'call_1', name: 'grep' } },
        { type: ContentTypes.TEXT, text: 'text carries no call' },
        { type: ContentTypes.TOOL_CALL, tool_call: { name: 'no id' } },
        undefined,
      ]),
    ).toEqual(new Set(['call_1']));
    expect(collectToolCallIds(undefined)).toEqual(new Set());
  });
});
describe('payloadParser reasoning override persistence', () => {
  it('returns the base value while the runtime endpoint option uses the override', () => {
    const req = {
      body: {
        endpointOption: {
          model_parameters: { model: 'gpt-5.1', reasoning_effort: 'high' },
        },
      },
      reasoningOverrideBase: {
        key: 'reasoning_effort',
        hadValue: true,
        value: 'low',
      },
    } as unknown as ServerRequest;

    expect(payloadParser({ req, endpoint: 'openAI' })).toEqual({
      model: 'gpt-5.1',
      reasoning_effort: 'low',
    });
    expect(req.body.endpointOption?.model_parameters?.reasoning_effort).toBe('high');
  });

  it('omits a transient override when no base value existed', () => {
    const req = {
      body: {
        endpointOption: {
          model_parameters: { model: 'gpt-5.1', reasoning_effort: 'high' },
        },
      },
      reasoningOverrideBase: {
        key: 'reasoning_effort',
        hadValue: false,
      },
    } as unknown as ServerRequest;

    expect(payloadParser({ req, endpoint: 'openAI' })).toEqual({ model: 'gpt-5.1' });
    expect(req.body.endpointOption?.model_parameters?.reasoning_effort).toBe('high');
  });

  it('restores the conversation thinking switch after a coupled Claude override', () => {
    const req = {
      body: {
        endpointOption: {
          model_parameters: { model: 'claude-sonnet-4-6', effort: 'max', thinking: true },
        },
      },
      reasoningOverrideBase: {
        key: 'effort',
        hadValue: true,
        value: 'low',
        thinkingHadValue: true,
        thinkingValue: false,
      },
    } as unknown as ServerRequest;

    expect(payloadParser({ req, endpoint: 'anthropic' })).toEqual({
      model: 'claude-sonnet-4-6',
      effort: 'low',
      thinking: false,
    });
  });
});

describe('prependFileContext', () => {
  it('prepends file context to string content', () => {
    const message: FormattedMessageWithContent = { content: 'Answer this question.' };

    prependFileContext(message, 'Attached file text');

    expect(message.content).toBe('Attached file text\nAnswer this question.');
  });

  it('prepends file context to the first text content part', () => {
    const message: FormattedMessageWithContent = {
      content: [
        { type: ContentTypes.IMAGE_URL, image_url: { url: 'data:image/png;base64,abc' } },
        { type: ContentTypes.TEXT, text: 'Answer this question.' },
      ],
    };

    prependFileContext(message, 'Attached file text');

    expect(Array.isArray(message.content)).toBe(true);
    if (!Array.isArray(message.content)) {
      throw new Error('Expected array content');
    }
    expect(message.content[1].text).toBe('Attached file text\nAnswer this question.');
    expect(message.content[0]).toEqual({
      type: ContentTypes.IMAGE_URL,
      image_url: { url: 'data:image/png;base64,abc' },
    });
  });

  it('adds a text content part when an array has no text part', () => {
    const message: FormattedMessageWithContent = {
      content: [{ type: ContentTypes.IMAGE_URL, image_url: { url: 'data:image/png;base64,abc' } }],
    };

    prependFileContext(message, 'Attached file text');

    expect(message.content).toEqual([
      { type: ContentTypes.TEXT, text: 'Attached file text' },
      { type: ContentTypes.IMAGE_URL, image_url: { url: 'data:image/png;base64,abc' } },
    ]);
  });

  it('replaces array content instead of editing the array the stored row shares', () => {
    const shared = [
      { type: ContentTypes.TEXT, text: 'Answer this question.' },
      { type: ContentTypes.IMAGE_URL, image_url: { url: 'data:image/png;base64,AAA' } },
    ];
    const message: FormattedMessageWithContent = { content: shared };
    prependFileContext(message, 'Attached file text');
    expect(shared[0]).toEqual({ type: ContentTypes.TEXT, text: 'Answer this question.' });
    expect(message.content).not.toBe(shared);
    if (!Array.isArray(message.content)) {
      throw new Error('Expected array content');
    }
    expect(message.content[0].text).toBe('Attached file text\nAnswer this question.');
    expect(message.content[1]).toBe(shared[1]);
  });

  it('leaves content unchanged when file context is empty', () => {
    const message: FormattedMessageWithContent = { content: 'Answer this question.' };

    prependFileContext(message, '');

    expect(message.content).toBe('Answer this question.');
  });
});

describe('prependQuotes', () => {
  it('prepends a single quote as a blockquote to string content', () => {
    const message: FormattedMessageWithContent = { content: 'Explain this.' };

    prependQuotes(message, ['the selected text']);

    expect(message.content).toBe('> the selected text\n\nExplain this.');
  });

  it('separates multiple quotes with a blank line', () => {
    const message: FormattedMessageWithContent = { content: 'Compare these.' };

    prependQuotes(message, ['first', 'second']);

    expect(message.content).toBe('> first\n\n> second\n\nCompare these.');
  });

  it('prepends to the first text part of array content, leaving other parts intact', () => {
    const message: FormattedMessageWithContent = {
      content: [
        { type: ContentTypes.IMAGE_URL, image_url: { url: 'data:image/png;base64,abc' } },
        { type: ContentTypes.TEXT, text: 'Explain this.' },
      ],
    };

    prependQuotes(message, ['excerpt']);

    if (!Array.isArray(message.content)) {
      throw new Error('Expected array content');
    }
    expect(message.content[1].text).toBe('> excerpt\n\nExplain this.');
    expect(message.content[0]).toEqual({
      type: ContentTypes.IMAGE_URL,
      image_url: { url: 'data:image/png;base64,abc' },
    });
  });

  it('adds a text part when an array has none', () => {
    const message: FormattedMessageWithContent = {
      content: [{ type: ContentTypes.IMAGE_URL, image_url: { url: 'data:image/png;base64,abc' } }],
    };

    prependQuotes(message, ['excerpt']);

    expect(message.content).toEqual([
      { type: ContentTypes.TEXT, text: '> excerpt' },
      { type: ContentTypes.IMAGE_URL, image_url: { url: 'data:image/png;base64,abc' } },
    ]);
  });

  it('leaves content unchanged when there are no quotes', () => {
    const message: FormattedMessageWithContent = { content: 'Explain this.' };

    prependQuotes(message, []);
    expect(message.content).toBe('Explain this.');

    prependQuotes(message, null);
    expect(message.content).toBe('Explain this.');
  });
});

describe('applyAttachmentOnlyText', () => {
  const withFiles = [{ file_id: 'f1' }] as TMessage['files'];

  it('substitutes text for an empty user turn that carries files', () => {
    const message: FormattedMessageWithContent = { role: 'user', content: '' };

    applyAttachmentOnlyText(message, withFiles);

    expect(message.content).toBe(ATTACHMENT_ONLY_TEXT);
  });

  it('leaves a user turn that already has text alone', () => {
    const message: FormattedMessageWithContent = { role: 'user', content: 'Summarize it' };

    applyAttachmentOnlyText(message, withFiles);

    expect(message.content).toBe('Summarize it');
  });

  it('leaves content that quotes or file context already filled alone', () => {
    const message: FormattedMessageWithContent = {
      role: 'user',
      content: [{ type: ContentTypes.TEXT, text: 'Attached file text' }],
    };

    applyAttachmentOnlyText(message, withFiles);

    expect(message.content).toEqual([{ type: ContentTypes.TEXT, text: 'Attached file text' }]);
  });

  it('ignores turns without files', () => {
    const message: FormattedMessageWithContent = { role: 'user', content: '' };

    applyAttachmentOnlyText(message, []);
    expect(message.content).toBe('');

    applyAttachmentOnlyText(message, null);
    expect(message.content).toBe('');
  });

  it('ignores non-user turns', () => {
    const message: FormattedMessageWithContent = { role: 'assistant', content: '' };

    applyAttachmentOnlyText(message, withFiles);

    expect(message.content).toBe('');
  });
});

describe('prepareTitleClientOptions', () => {
  it('strips Responses modelKwargs.text for structured titles without mutating the source config', () => {
    const sourceKwargs = {
      max_output_tokens: 1024,
      text: { format: { type: 'text' } },
      store: false,
    };
    const llmConfig = {
      model: 'gpt-5.6',
      streaming: true,
      maxTokens: 512,
      useResponsesApi: true,
      modelKwargs: sourceKwargs,
    };

    const prepared = prepareTitleClientOptions({
      llmConfig,
      configOptions: { baseURL: 'https://api.openai.com/v1' },
      titleMethod: TitleMethod.STRUCTURED,
    });

    expect(prepared).toEqual({
      model: 'gpt-5.6',
      useResponsesApi: true,
      modelKwargs: { store: false },
      configuration: { baseURL: 'https://api.openai.com/v1' },
    });
    expect(sourceKwargs).toEqual({
      max_output_tokens: 1024,
      text: { format: { type: 'text' } },
      store: false,
    });
  });

  it('keeps Responses modelKwargs.text for completion titles (e.g. LM Studio)', () => {
    const prepared = prepareTitleClientOptions({
      llmConfig: {
        model: 'qwen2.5-7b',
        useResponsesApi: true,
        modelKwargs: { text: { format: { type: 'text' } } },
      },
      titleMethod: TitleMethod.COMPLETION,
    });

    expect(prepared.modelKwargs).toEqual({ text: { format: { type: 'text' } } });
  });

  it('drops empty modelKwargs when only Responses text and output caps were present', () => {
    const prepared = prepareTitleClientOptions({
      llmConfig: {
        model: 'gpt-5.6',
        useResponsesApi: true,
        modelKwargs: { max_output_tokens: 512, text: { format: { type: 'text' } } },
      },
    });

    expect(prepared.modelKwargs).toBeUndefined();
  });

  it('preserves the original Anthropic clientOptions reference when it carries defaultHeaders', () => {
    const anthropicCarrier = { defaultHeaders: { 'X-Custom': '1' } };
    const prepared = prepareTitleClientOptions({
      llmConfig: {
        model: 'claude-sonnet-4-5',
        streaming: true,
        clientOptions: anthropicCarrier,
      },
      titleMethod: TitleMethod.STRUCTURED,
    });

    expect(prepared.clientOptions).toBe(anthropicCarrier);
  });

  it('preserves Anthropic clientOptions and createClient when only fetchOptions is set', () => {
    const anthropicCarrier = { fetchOptions: { redirect: 'error' } };
    const createClient = jest.fn();
    const prepared = prepareTitleClientOptions({
      llmConfig: {
        model: 'claude-sonnet-4-5',
        streaming: true,
        createClient,
        clientOptions: anthropicCarrier,
      },
      titleMethod: TitleMethod.STRUCTURED,
    });

    expect(prepared.clientOptions).toBe(anthropicCarrier);
    expect(prepared.createClient).toBe(createClient);
  });
});
