import type {
  ChannelArtifact,
  ChannelRunView,
  ChannelRunFailureCode,
} from 'librechat-data-provider';
import {
  chunkText,
  safeMrkdwn,
  rendererVersion,
  makeSlackPlan,
  validArtifact,
  renderAgentAnswer,
  streamFinalization,
  renderRichAnswer,
  supportedRenderer,
  presentationFormat,
  durableSlackMessage,
  renderSlackDocument,
  safeConversationURL,
  safeSummarySessionURL,
  accountingPriceDescription,
  privateReason,
} from './render';

function run(): ChannelRunView {
  return {
    runId: 'run-12345678',
    channelId: 'channel-1',
    revision: 'revision-1',
    state: 'delivering',
    sequence: 1,
    admission: {
      actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
      eventId: 'event-1',
      externalChannelId: 'C1',
      externalThreadKey: 'C1:123.456',
      externalMessageKey: 'C1:123.457',
      input: 'hello',
    },
    cancellationRequested: false,
    receipts: [],
    snapshot: {
      text: 'Hello **world**',
      status: 'completed',
      elapsedMs: 1250,
      responseId: 'resp_1',
    },
  };
}

const artifact: ChannelArtifact = {
  artifactId: 'opaque-file-1',
  filename: 'report.txt',
  mediaType: 'text/plain',
  bytes: 10,
  sha256: 'a'.repeat(64),
};

describe('Slack answer rendering', () => {
  it('honors configured budgets above 64 messages for ordinary answers', () => {
    const view = run();
    view.snapshot!.text = '# Heading\n\n'.repeat(2700);
    const plan = makeSlackPlan(view, false, 100);
    expect(plan.parts.length).toBeGreaterThan(64);
    expect(plan.parts.length).toBeLessThanOrEqual(100);
    expect(plan.parts.map((part) => part.text).join('')).not.toContain('Reply shortened');
    for (const part of plan.parts)
      expect(() => durableSlackMessage(part, plan.rendererVersion)).not.toThrow();
  });

  describe('a stopped run', () => {
    const stopped = (text: string, native = false, budget = 100) => {
      const view = run();
      view.snapshot = { text, status: 'cancelled', elapsedMs: 1250, responseId: 'resp_1' };
      const plan = makeSlackPlan(view, native, budget);
      for (const part of plan.parts)
        expect(() => durableSlackMessage(part, plan.rendererVersion)).not.toThrow();
      return plan.parts.map((part) => part.text).join('\n');
    };

    it.each([true, false])('keeps its text, then says it was stopped (native %p)', (native) => {
      const text = stopped('Half an answer', native);
      expect(text).toMatch(/Half an answer\n\nStopped\./);
      expect(text).not.toContain('This request was cancelled.');
    });

    it.each(['', '  \n', '```librechat-presentation\n{"blocks":['])(
      'says it was cancelled when there is nothing to keep: %j',
      (text) => {
        expect(stopped(text)).toContain('This request was cancelled.');
        expect(stopped(text)).not.toContain('Stopped.');
      },
    );

    it('puts the line after a code block that was still open, not inside it', () => {
      const view = run();
      view.snapshot = {
        text: 'Run:\n```sh\nnpm ci',
        status: 'cancelled',
        elapsedMs: 1,
        responseId: 'resp_1',
      };
      const plan = makeSlackPlan(view, true);
      const blocks = durableSlackMessage(plan.parts[0], plan.rendererVersion).blocks ?? [];
      expect(blocks).toContainEqual({
        type: 'section',
        text: { type: 'plain_text', text: 'Stopped.' },
      });
      expect(JSON.stringify(blocks.filter((block) => block.type !== 'section'))).not.toContain(
        'Stopped.',
      );
    });

    it.each(['```librechat-presentation\n{"blocks":[', '```librechat-pre'])(
      'leaves out a formatted view it had not finished: %j',
      (view) => {
        const text = stopped('Here it is:\n' + view);
        expect(text).toMatch(/Here it is:\n\nStopped\./);
        expect(text).not.toContain('librechat-pre');
        expect(text).not.toContain('"blocks"');
      },
    );

    it('keeps an example of a formatted view inside another code block, and what follows it', () => {
      const example = '````markdown\n```librechat-presentation\n{}\n';
      const text = stopped('Example:\n' + example + '````\nExplanation');
      expect(text).toContain('librechat-presentation');
      expect(text).toMatch(/Explanation\n\nStopped\./);
      expect(stopped('Example:\n' + example)).toContain('librechat-presentation');
    });

    it('leaves out an unfinished view whose own JSON mentions the marker', () => {
      const text = stopped(
        'Here it is:\n```librechat-presentation\n{"blocks":[{"code":"```librechat-presentation',
      );
      expect(text).toMatch(/Here it is:\n\nStopped\./);
      expect(text).not.toContain('"blocks"');
    });

    it('keeps an unfinished code block in another language', () => {
      expect(stopped('Run:\n```lua\nprint(1)')).toContain('print(1)');
    });

    it('still says it was stopped when the text is shortened to the delivery limit', () => {
      const text = stopped('word '.repeat(20_000), false, 1);
      expect(text).toContain('Stopped.');
      expect(text).toContain('Reply shortened');
    });
  });

  describe('an answer that is not whole', () => {
    const plan = (
      text: string,
      incomplete: NonNullable<ChannelRunView['snapshot']>['incomplete'],
      native = false,
    ) => {
      const view = run();
      view.snapshot = {
        text,
        incomplete,
        status: 'completed',
        elapsedMs: 1250,
        responseId: 'resp_1',
      };
      const made = makeSlackPlan(view, native);
      expect(streamFinalization(view, made.parts, '', made.rendererVersion)).toBeNull();
      return made.parts.map((part) => part.text).join('\n');
    };

    it.each([
      ['max_output_tokens', 'length limit'],
      ['max_tool_calls', 'step limit'],
      ['content_filter', 'content filter'],
    ] as const)('says why it ends (%s)', (incomplete, reason) => {
      for (const native of [true, false]) {
        const text = plan('Half an answer', incomplete, native);
        expect(text).toMatch(/Half an answer\n\nThe /);
        expect(text).toContain(reason);
      }
      const empty = plan('', incomplete);
      expect(empty).toContain(reason);
      expect(empty).not.toContain('without a text reply');
    });

    it('leaves out a formatted view it had not finished', () => {
      const text = plan('Here it is:\n```librechat-presentation\n{"blocks":[', 'max_output_tokens');
      expect(text).toContain('length limit');
      expect(text).not.toContain('"blocks"');
    });
  });

  it('shows bullets Slack would otherwise print as hyphens, and keeps every other marker', () => {
    const list = '- one\n  - nested *a*\n    * deeper\n+ two\n\n1. first\n   - under it\n2. second';
    const [message] = renderSlackDocument(list);
    expect(message.text).toBe(
      '• one\n  ◦ nested _a_\n    ◦ deeper\n\n• two\n\n1. first\n   ◦ under it\n2. second',
    );
    expect(renderSlackDocument('a - b\n\n`- code`')[0].text).toBe('a - b\n\n`- code`');
  });

  it('parses balanced and escaped link parentheses without touching literal code', () => {
    expect(safeMrkdwn('[docs](https://example.com/Foo_(bar))')).toBe(
      '<https://example.com/Foo_(bar)|docs>',
    );
    expect(safeMrkdwn('[docs](https://example.com/a_(b_(c)))')).toBe(
      '<https://example.com/a_(b_(c))|docs>',
    );
    expect(safeMrkdwn(String.raw`[docs](https://example.com/a\(b\))`)).toBe(
      '<https://example.com/a(b)|docs>',
    );
    expect(safeMrkdwn('`[docs](https://example.com/Foo_(bar))`')).toBe(
      '`[docs](https://example.com/Foo_(bar))`',
    );
    expect(safeMrkdwn('[unsafe](javascript:alert(1))')).toBe('unsafe');
    expect(safeMrkdwn('[unfinished](https://example.com/a_(b)')).toBe(
      '[unfinished](<https://example.com/a_(b)>',
    );
  });

  it.each([1, 2, 3, 100])('keeps required text and artifact groups within budget %i', (budget) => {
    const view = run();
    view.snapshot!.artifacts = [artifact];
    const plan = makeSlackPlan(view, false, budget);
    expect(plan.parts.length).toBeLessThanOrEqual(budget);
    expect(plan.parts[0].required).toBe(true);
    expect(plan.parts[0].text).toContain('Hello');
    if (plan.parts.some((part) => part.kind === 'artifact'))
      expect(plan.parts.some((part) => part.operationId.endsWith(':artifact-status'))).toBe(true);
    else expect(plan.parts[0].text).toContain('omitted');
  });

  it('keeps what an answer went without when its text is shortened', () => {
    const view = run();
    view.snapshot!.text = 'answer '.repeat(15000);
    view.snapshot!.toolsLeftOut = 'tool_unavailable';
    const [part] = makeSlackPlan(view, false, 1).parts;
    expect(part.text).toContain('Reply shortened');
    expect(part.text).toContain('I answered without a tool server that did not respond.');
    expect(Buffer.byteLength(part.text)).toBeLessThanOrEqual(39000);
  });

  it('says what an answer went without once when the cut keeps the end of its text', () => {
    const view = run();
    /** Long enough that only the footer does not fit beside the answer and its note. */
    view.snapshot!.text = 'answer '.repeat(5540);
    view.snapshot!.toolsLeftOut = 'tool_unavailable';
    view.snapshot!.usage = {
      inputTokens: 123456789,
      outputTokens: 123456789,
      totalTokens: 246913578,
    };
    const [part] = makeSlackPlan(view, false, 1, { telemetryFooter: true }).parts;
    expect(part.text).toContain('Reply shortened');
    expect(part.text.split('I answered without a tool server')).toHaveLength(2);
  });

  it('reflows rich blocks and explicitly bounds oversized required output under a reduced budget', () => {
    const view = run();
    view.snapshot!.text = 'answer '.repeat(15000);
    const plan = makeSlackPlan(view, false, 1);
    expect(plan.parts).toHaveLength(1);
    expect(plan.parts[0].text).toContain('Reply shortened');
    expect(Buffer.byteLength(plan.parts[0].text)).toBeLessThan(40000);
    expect(view.snapshot!.text.length).toBe(105000);
  });

  it.each([2795, 2799, 2800, 2801])(
    'keeps complete formatting tokens at the %i-byte boundary',
    (prefix) => {
      for (const token of [
        [
          '[docs](https://example.com/Foo_(bar)?x=1&y=2)',
          '<https://example.com/Foo_(bar)?x=1&amp;y=2|docs>',
        ],
        ['`code <@U1> **literal**`', '`code &lt;@U1&gt; **literal**`'],
        ['**bold words**', '*bold words*'],
        ['**bold\nwords**', '*bold\nwords*'],
        ['_italic words_', '_italic words_'],
        ['~strike words~', '~strike words~'],
        ['&', '&amp;'],
      ]) {
        const source = 'x'.repeat(prefix) + ' ' + token[0] + ' tail';
        const blocks = renderSlackDocument(source).flatMap((message) => message.blocks ?? []);
        const texts = blocks.flatMap((block) =>
          block.type === 'section' ? [block.text.text] : [],
        );
        expect(texts.some((text) => text.includes(token[1]))).toBe(true);
        expect(texts.every((text) => Buffer.byteLength(text) <= 2800)).toBe(true);
        expect(texts.join('')).toBe(safeMrkdwn(source));
      }
    },
  );

  it('preserves UTF8 and large atomic tokens with bounded explicit plain-text fallback', () => {
    const source = '🙂'.repeat(699) + '[docs](https://example.com/a_(b))';
    const texts = renderSlackDocument(source)
      .flatMap((message) => message.blocks ?? [])
      .flatMap((block) => (block.type === 'section' ? [block.text.text] : []));
    expect(texts.join('')).toBe(safeMrkdwn(source));
    expect(texts.every((text) => Buffer.byteLength(text) <= 2800)).toBe(true);
    for (const [large, plain] of [
      [
        '[docs](https://example.com/' + 'a'.repeat(3000) + ')',
        'docs (https://example.com/' + 'a'.repeat(3000) + ')',
      ],
      ['`' + 'x'.repeat(3000) + '`', 'x'.repeat(3000)],
      ['**' + 'x'.repeat(3000) + '**', 'x'.repeat(3000)],
    ]) {
      const blocks = renderSlackDocument(large).flatMap((message) => message.blocks ?? []);
      expect(
        blocks.every((block) => block.type === 'section' && block.text.type === 'plain_text'),
      ).toBe(true);
      expect(
        blocks.flatMap((block) => (block.type === 'section' ? [block.text.text] : [])).join(''),
      ).toBe(plain);
    }
  });

  it('uses GFM link grammar for nested labels, references and autolinks', () => {
    const url = 'https://example.com/__file__?q=**value**';
    expect(safeMrkdwn('[outer **bold** and `code`](' + url + ' "title")')).toBe(
      '<' + url + '|outer bold and code>',
    );
    const source = '[guide][DOC] and [doc]\n\n[doc]: ' + url + ' "title"';
    expect(safeMrkdwn(source)).toBe('<' + url + '|guide> and <' + url + '|doc>\n\n');
    expect(renderAgentAnswer(source)[0].blocks).toEqual([{ type: 'markdown', text: source }]);
    expect(renderSlackDocument(source)[0].text).toBe('<' + url + '|guide> and <' + url + '|doc>');
    // Bare autolinks exclude trailing Markdown punctuation under GFM.
    expect(safeMrkdwn(url + 'end')).toBe('<' + url + 'end>');
    expect(safeMrkdwn('<' + url + '>')).toBe('<' + url + '>');
    expect(safeMrkdwn('`[doc]`\n\n[doc]: ' + url)).toBe('`[doc]`\n\n');
  });

  it('sanitizes reference targets and oversized fallback without resurrecting credentials', () => {
    const source = '[label][secret]\n\n[secret]: https://user:password@example.com/private';
    for (const messages of [renderSlackDocument(source), renderAgentAnswer(source)]) {
      expect(JSON.stringify(messages)).not.toContain('password');
      expect(messages[0].text).toContain('label');
    }
    const large = '**' + 'x'.repeat(3000) + ' [private](https://user:password@example.com)**';
    const messages = renderSlackDocument(large);
    expect(JSON.stringify(messages)).not.toContain('password');
    expect(
      messages
        .flatMap((message) => message.blocks ?? [])
        .every((block) => block.type === 'section' && block.text.type === 'plain_text'),
    ).toBe(true);
    expect(messages.map((message) => message.plain).join('')).toContain('private');
  });

  it.each(['https://user:password@example.com', 'javascript:alert'])(
    'keeps synthetic GFM nodes inside the link sanitizer for %s',
    (target) => {
      const source = JSON.stringify({
        version: 1,
        blocks: [
          {
            type: 'card',
            body: `[private](${target})`,
            links: [{ url: 'https://docs.slack.dev/' }],
          },
        ],
      });
      expect(safeMrkdwn(source)).not.toContain(target);
      for (const messages of [renderSlackDocument(source), renderAgentAnswer(source)]) {
        const serialized = JSON.stringify(messages);
        expect(serialized).not.toContain(target);
        expect(serialized).toContain('private');
        expect(serialized).toContain('https://docs.slack.dev/');
        expect(
          messages.some((message) => message.blocks?.some((block) => block.type === 'markdown')),
        ).toBe(false);
      }
    },
  );

  it('bounds escaped semantic fallback and keeps safe link destinations readable', () => {
    const view = run();
    view.snapshot!.text = ('&'.repeat(3000) + ' [docs](https://example.com/__file__)\n\n').repeat(
      8,
    );
    const plan = makeSlackPlan(view, false, 1);
    expect(plan.parts).toHaveLength(1);
    const message = durableSlackMessage(plan.parts[0], rendererVersion);
    expect(Buffer.byteLength(message.text)).toBeLessThanOrEqual(39000);
    expect(message.text).toContain('Reply shortened');
    const plain = message.blocks
      ?.flatMap((block) => (block.type === 'section' ? [block.text.text] : []))
      .join('');
    expect(plain).toContain('docs (https://example.com/__file__)');
    expect(plain).not.toContain('<https://');
    expect(plan.parts[0]).not.toHaveProperty('plain');
  });

  it('fills every usable slot while preserving artifact/status grouping', () => {
    const view = run();
    view.snapshot!.artifacts = [artifact, { ...artifact, artifactId: 'bad', filename: '../bad' }];
    view.snapshot!.summary = {
      version: 1,
      scope: 'actor_lane',
      includesCurrent: true,
      throughSequence: 1,
      expectedRuns: 1,
      observedRuns: 1,
      priorRuns: 0,
      costUSD: { coverage: 'unavailable', coveredRuns: 0 },
      elapsedMs: { coverage: 'unavailable', coveredRuns: 0 },
      tokens: { coverage: 'unavailable', coveredRuns: 0 },
      session: { url: 'https://chat.example.com/c/session' },
    };
    for (const budget of [1, 2, 3, 4, 5, 6]) {
      const plan = makeSlackPlan(view, false, budget);
      expect(plan.parts).toHaveLength(Math.min(budget, 5));
      expect(plan.parts[0].required).toBe(true);
      if (plan.parts.some((part) => part.kind === 'artifact'))
        expect(plan.parts.some((part) => part.operationId.endsWith(':artifact-status'))).toBe(true);
      for (const part of plan.parts)
        expect(() => durableSlackMessage(part, rendererVersion)).not.toThrow();
      expect(makeSlackPlan(view, false, budget)).toEqual(plan);
      if (budget >= 4) expect(plan.parts.some((part) => part.traceUrl)).toBe(true);
    }
  });

  it('reflows reduced-budget output as bounded plain text without splitting formatted block syntax', () => {
    const view = run();
    view.snapshot!.text =
      'x'.repeat(38990) + ' [docs](https://example.com/a_(b)) ' + 'tail '.repeat(500);
    const plan = makeSlackPlan(view, false, 1);
    expect(plan.parts).toHaveLength(1);
    const message = durableSlackMessage(plan.parts[0], rendererVersion);
    expect(
      message.blocks?.every(
        (block) => block.type === 'section' && block.text.type === 'plain_text',
      ),
    ).toBe(true);
    expect(message.text).toContain('Reply shortened');
    expect(Buffer.byteLength(message.text)).toBeLessThan(40000);
    expect(supportedRenderer(rendererVersion)).toBe(true);
    expect(() =>
      durableSlackMessage(
        {
          ...plan.parts[0],
          presentation: {
            format: presentationFormat,
            payload: JSON.stringify([
              { type: 'section', text: { type: 'mrkdwn', text: 'current' } },
            ]),
          },
        },
        rendererVersion,
      ),
    ).not.toThrow();
  });

  it('preserves existing formatting when an omission notice fits and bounds every serialized fallback', () => {
    const view = run();
    view.snapshot!.artifacts = [artifact];
    const part = makeSlackPlan(view, false, 1).parts[0];
    const message = durableSlackMessage(part, rendererVersion);
    expect(
      message.blocks?.some(
        (block) =>
          block.type === 'section' &&
          block.text.type === 'mrkdwn' &&
          block.text.text.includes('*world*'),
      ),
    ).toBe(true);
    expect(
      message.blocks?.some(
        (block) =>
          block.type === 'section' &&
          block.text.type === 'plain_text' &&
          block.text.text.includes('omitted'),
      ),
    ).toBe(true);
    view.snapshot!.text = '\u0000'.repeat(15000);
    for (const generated of makeSlackPlan(view, false, 1).parts) {
      if (generated.presentation)
        expect(Buffer.byteLength(generated.presentation.payload)).toBeLessThanOrEqual(64000);
      expect(() => durableSlackMessage(generated, rendererVersion)).not.toThrow();
    }
  });

  it.each([
    '__file__',
    '**file**',
    'a__b__c?x=__query__&y=**query**',
    'a`b`c',
    'a_(b_(c))__name__',
    'a**file**?q=__x__',
  ])('never formats the destination %s after constructing a link', (path) => {
    const url = 'https://example.com/' + path;
    const source = '[docs](' + url + ')';
    const wire = '<' + url.replaceAll('&', '&amp;') + '|docs>';
    expect(safeMrkdwn(source)).toBe(wire);
    expect(renderAgentAnswer(source)[0].blocks).toEqual([{ type: 'markdown', text: source }]);
    const long = renderAgentAnswer('x'.repeat(12001) + ' ' + source);
    expect(
      long
        .flatMap((message) => message.blocks ?? [])
        .some((block) => block.type === 'section' && block.text.text.includes(wire)),
    ).toBe(true);
  });

  it('formats prose around immutable link/code atoms and keeps fence line boundaries', () => {
    const link = '[docs](https://example.com/__file__)';
    expect(safeMrkdwn('**Before ' + link + ' `__literal__` after**')).toBe(
      '*Before <https://example.com/__file__|docs> `__literal__` after*',
    );
    expect(safeMrkdwn('```txt\n__literal__\n```\n# ' + link)).toBe(
      '```txt\n__literal__\n```\n*<https://example.com/__file__|docs>*',
    );
    const forged = '\0' + 'a'.repeat(64) + ':0\0';
    expect(safeMrkdwn(forged + link)).toBe(
      forged.replaceAll('\0', '\ufffd') + '<https://example.com/__file__|docs>',
    );
    const unmatched = Array.from({ length: 256 }, (_, i) => 'x' + '`'.repeat(i + 1) + 'y').join('');
    expect(safeMrkdwn(unmatched)).toBe(unmatched);
  });

  it.each([2790, 2795, 2800, 2805])(
    'retains source atom boundaries through enclosing styles at offset %i',
    (offset) => {
      const source =
        '**Before [docs](https://example.com/__file__?q=**value**) `__literal__` after**';
      const expected =
        '*Before <https://example.com/__file__?q=**value**|docs> `__literal__` after*';
      const messages = renderSlackDocument('x'.repeat(offset) + source);
      const sections = messages
        .flatMap((message) => message.blocks ?? [])
        .flatMap((block) => (block.type === 'section' ? [block.text] : []));
      expect(
        sections.some((section) => section.type === 'mrkdwn' && section.text.includes(expected)),
      ).toBe(true);
      expect(sections.map((section) => section.text).join('')).toBe('x'.repeat(offset) + expected);
      const oversized = renderSlackDocument(
        '**' + 'x'.repeat(offset) + ' [docs](https://example.com/**path**) after**',
      );
      expect(
        oversized
          .flatMap((message) => message.blocks ?? [])
          .every((block) => block.type === 'section' && block.text.type === 'plain_text'),
      ).toBe(true);
    },
  );

  it('converts prose but leaves code syntax untouched', () => {
    expect(
      safeMrkdwn(
        '# Title\n**bold** __bold__ [site](https://example.com/a?x=1&y=2)\n```js\n**literal**\n```',
      ),
    ).toBe(
      '*Title*\n*bold* *bold* <https://example.com/a?x=1&amp;y=2|site>\n```js\n**literal**\n```',
    );
  });

  it('escapes native mentions and rejects unsafe links without dropping the label', () => {
    const rendered = safeMrkdwn(
      '<!here> <@U1> <#C1> [bad](javascript:alert) [credentials](https://user:secret@example.com) [safe](https://example.com)',
    );
    expect(rendered).toContain('&lt;!here&gt; &lt;@U1&gt; &lt;#C1&gt; bad credentials');
    expect(rendered).toContain('<https://example.com|safe>');
    expect(rendered).not.toContain('javascript:');
    expect(rendered).not.toContain('secret');
    for (const mention of ['<!here>', '<@U1>', '<#C1>']) {
      const message = renderAgentAnswer(mention)[0];
      expect(message.blocks?.[0].type).toBe('section');
      expect(message.text).not.toContain(mention);
    }
  });

  it('uses native markdown only for bounded final answers', () => {
    const messages = renderAgentAnswer('# Title\n\n**Bold** and [site](https://example.com)');
    expect(messages).toHaveLength(1);
    expect(messages[0].blocks).toEqual([
      { type: 'markdown', text: '# Title\n\n**Bold** and [site](https://example.com)' },
    ]);
    expect(renderAgentAnswer('a'.repeat(12001))[0].blocks?.[0].type).toBe('section');
  });

  it('renders headings, tables, code and dividers without losing the fallback', () => {
    const messages = renderSlackDocument(
      '# Title\n\n| A | B |\n| --- | :---: |\n| 1 | 2 |\n\n```ts\nconst x = "<@U1>";\n```\n\n---\n\nDone',
    );
    expect(messages.flatMap((message) => message.blocks?.map((block) => block.type))).toEqual([
      'header',
      'table',
      'rich_text',
      'divider',
      'section',
    ]);
    expect(messages.map((message) => message.text).join('\n')).toContain(
      'const x = "&lt;@U1&gt;";',
    );
    expect(
      messages.flatMap((message) => message.blocks).find((block) => block?.type === 'rich_text'),
    ).toEqual({
      type: 'rich_text',
      elements: [
        {
          type: 'rich_text_preformatted',
          elements: [{ type: 'text', text: 'const x = "<@U1>";' }],
        },
      ],
    });
  });

  it('falls back to prose for malformed and oversized tables', () => {
    for (const value of [
      '| A | B |\n| --- | --- |\n| only one |',
      '| A |\n| --- |\n' + '| row |\n'.repeat(21),
    ]) {
      expect(
        renderSlackDocument(value)
          .flatMap((message) => message.blocks)
          .some((block) => block?.type === 'table'),
      ).toBe(false);
    }
  });

  it('bounds UTF-8 chunks and reopens long code fences', () => {
    const value = '🙂'.repeat(5000);
    expect(chunkText(value, 2800).join('')).toBe(value);
    for (const chunk of chunkText(value, 2800)) {
      expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(2800);
      expect(chunk).not.toContain('\ufffd');
    }
    const messages = renderSlackDocument('```\n' + value + '\n```');
    const blocks = messages.flatMap((message) => message.blocks ?? []);
    expect(blocks.length).toBeGreaterThan(1);
    for (const block of blocks) {
      expect(block.type).toBe('rich_text');
    }
    for (const message of messages) {
      expect(Buffer.byteLength(message.text)).toBeLessThanOrEqual(39000);
      expect((message.text.match(/```/g) ?? []).length % 2).toBe(0);
    }
  });

  it('retains empty fences and obeys the forty-block payload budget', () => {
    for (const value of ['```\n```', '# heading\n\n'.repeat(100)]) {
      for (const message of renderSlackDocument(value)) {
        expect((message.blocks ?? []).length).toBeLessThanOrEqual(40);
      }
      const view = run();
      view.snapshot!.text = value;
      for (const part of makeSlackPlan(view).parts) {
        expect(() => durableSlackMessage(part, rendererVersion)).not.toThrow();
      }
    }
  });
});

describe('immutable Slack plans', () => {
  it('creates deterministic parts, feedback and persisted final presentation', () => {
    const view = run();
    const plan = makeSlackPlan(view, true);
    expect(plan).toEqual(makeSlackPlan(view, true));
    expect(plan.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(plan.rendererVersion).toBe(rendererVersion);
    expect(plan.parts[0].operationId).toBe('run-12345678:reply:0');
    expect(plan.parts[0].required).toBe(true);
    expect(plan.parts[0].presentation?.format).toBe(presentationFormat);
    expect(durableSlackMessage(plan.parts[0], rendererVersion).blocks?.at(-1)?.type).toBe(
      'context_actions',
    );
    const saved = structuredClone(plan.parts[0]);
    view.snapshot!.text = 'Changed after the operation started';
    expect(durableSlackMessage(saved, rendererVersion).text).toContain('Hello *world*');
    expect(durableSlackMessage(saved, rendererVersion).text).not.toContain('Changed');
    view.plan = plan;
    expect(() => makeSlackPlan(view, true)).toThrow('must not be regenerated');
  });

  it.each([
    'slack-text-v1',
    'slack-structured-v2',
    'slack-structured-v3',
    'slack-structured-v4',
    'slack-structured-v5',
    'slack-structured-v6',
    'slack-structured-v7',
  ])(
    'rejects unsupported pre-release renderer %s instead of rewriting its saved payload',
    (version) => {
      const part = makeSlackPlan(run()).parts[0];
      expect(supportedRenderer(version)).toBe(false);
      expect(() => durableSlackMessage(part, version)).toThrow('Unsupported renderer');
    },
  );

  it('preserves persisted Unicode payloads counted by code points, not UTF-16 units', () => {
    const part = makeSlackPlan(run()).parts[0];
    part.presentation = {
      format: presentationFormat,
      payload: JSON.stringify([{ type: 'markdown', text: '🙂'.repeat(12000) }]),
    };
    expect(durableSlackMessage(part, rendererVersion).blocks).toHaveLength(1);
  });

  it.each([
    'null',
    '{}',
    '[]',
    '[{}]',
    '[{"type":"unknown"}]',
    '[{"type":"divider","url":"https://example.com"}]',
    '[{"type":"section","text":{"type":"html","text":"wrong"}}]',
    '[{"type":"rich_text","elements":[]}]',
    '[{"type":"table","rows":[[{"type":"raw_text","text":"x"}],[]]}]',
    '[{"type":"divider"}] {}',
    ' '.repeat(64001),
  ])('rejects corrupt or unsupported persisted block shapes', (payload) => {
    const part = makeSlackPlan(run()).parts[0];
    part.presentation = { format: presentationFormat, payload };
    expect(() => durableSlackMessage(part, rendererVersion)).toThrow();
  });

  it('shows the text of a stopped run but not of a failed one, and attaches the artifacts of neither', () => {
    for (const status of ['failed', 'cancelled'] as const) {
      const view = run();
      view.snapshot!.status = status;
      view.snapshot!.text = 'partial answer';
      view.snapshot!.artifacts = [artifact];
      const plan = makeSlackPlan(view, true);
      expect(plan.parts.some((part) => part.kind === 'artifact')).toBe(false);
      expect(
        plan.parts
          .map((part) => part.text)
          .join()
          .includes('partial answer'),
      ).toBe(status === 'cancelled');
      expect(
        durableSlackMessage(plan.parts[0], rendererVersion).blocks?.some(
          (block) => block.type === 'context_actions',
        ),
      ).toBe(false);
    }
  });

  it('requires a terminal snapshot and a completed Responses cursor', () => {
    const view = run();
    view.snapshot!.status = 'running';
    expect(() => makeSlackPlan(view)).toThrow('terminal');
    view.snapshot!.status = 'completed';
    delete view.snapshot!.responseId;
    expect(() => makeSlackPlan(view)).toThrow('cursor');
  });

  it('maps stable unreadable-file failure codes to actionable Slack copy without retry wording', () => {
    const view = run();
    view.snapshot = {
      status: 'failed',
      failureCode: 'inbound_files_missing_scope',
      text: '',
      elapsedMs: 10,
    };
    const plan = makeSlackPlan(view, true);
    expect(plan.parts[0].text).toContain('files:read');
    expect(plan.parts[0].text).not.toContain('Please try again');

    const vision = run();
    vision.snapshot = {
      status: 'failed',
      failureCode: 'inbound_files_vision_disabled',
      text: '',
      elapsedMs: 10,
    };
    expect(makeSlackPlan(vision, true).parts[0].text).toContain('vision enabled');

    const limit = run();
    limit.snapshot = {
      status: 'failed',
      failureCode: 'inbound_files_too_large',
      text: '',
      elapsedMs: 10,
    };
    const limitText = makeSlackPlan(limit, true).parts[0].text;
    expect(limitText).toContain('size or text length limit');
    expect(limitText).not.toContain('file size limit');
  });

  it('handles empty answers and unavailable attachments without claiming success text', () => {
    const view = run();
    view.snapshot!.text = '   ';
    view.snapshot!.artifactsUnavailable = true;
    const plan = makeSlackPlan(view, true);
    expect(plan.parts[0].text).toContain('finished without a text reply');
    expect(plan.parts[0].text).toContain('Attachments are unavailable');
    expect(
      durableSlackMessage(plan.parts[0], rendererVersion).blocks?.some(
        (block) => block.type === 'context_actions',
      ),
    ).toBe(false);
  });

  describe('the answer as a file', () => {
    const sha256 = 'b'.repeat(64);
    const answer: ChannelArtifact = {
      artifactId: `answer:${sha256}`,
      filename: 'agent-response.md',
      mediaType: 'text/markdown',
      bytes: 10,
      sha256,
    };
    const files = (text: string, budget?: number, telemetryFooter = false) => {
      const view = run();
      view.snapshot!.text = text;
      view.snapshot!.artifacts = [answer];
      const { parts } = makeSlackPlan(view, false, budget, { telemetryFooter });
      return parts.filter(
        ({ kind, operationId }) => kind === 'artifact' || operationId.endsWith(':artifact-status'),
      );
    };
    const table = {
      type: 'table',
      title: 'Sizes',
      columns: ['Name'],
      rows: [['small']],
    };
    const view = (blocks: object[]) =>
      '```librechat-presentation\n' + JSON.stringify({ version: 1, blocks }) + '\n```';

    it.each([
      ['a code block', '```sql\nSELECT 1\n```'],
      ['a Markdown table', '| a |\n| - |\n| 1 |'],
      ['a long answer Slack shows in full', 'word '.repeat(2000)],
      ['a formatted view', 'Sizes:\n\n' + view([table])],
      ['a quoted example of a formatted view', '````md\n' + view([{ type: 'unknown' }]) + '\n````'],
      ['an example with text after it', view([{ type: 'unknown' }]) + '\n\nThat is the format.'],
    ])('is not attached to %s', (_name, text) => expect(files(text)).toEqual([]));

    it('is attached when a formatted view could not be shown', () =>
      expect(files(view([{ type: 'unknown' }]))).toHaveLength(2));

    it('is attached when the delivery limit turns formatted views into plain text', () => {
      const text = view([table, table, table, table]);
      expect(files(text)).toEqual([]);
      expect(files(text, 3)).toHaveLength(2);
    });

    it('is attached when the footer makes a formatted view too large to show', () => {
      // The largest view Slack can still be sent: escaped quotes fill the payload faster than the text.
      const quotes = (length: number) => {
        const text = { type: 'text', text: '"'.repeat(length) };
        const container = { type: 'container', title: 'Quotes', blocks: Array(6).fill(text) };
        return view([{ type: 'layout', title: 'Quotes', rows: [[container]] }]);
      };
      const shown = (text: string) => renderRichAnswer(text)[0].blocks?.length === 1;
      let [fits, over] = [1000, 3000];
      expect([shown(quotes(fits)), shown(quotes(over))]).toEqual([true, false]);
      while (over - fits > 1) {
        const middle = Math.floor((fits + over) / 2);
        if (shown(quotes(middle))) fits = middle;
        else over = middle;
      }
      const text = quotes(fits);
      expect(files(text, undefined, true)).toHaveLength(2);
    });

    it.each([3, 5])('replaces the last text when the reply is shortened to %i parts', (budget) =>
      expect(files('word '.repeat(40_000), budget)).toHaveLength(2),
    );

    it('leaves the only parts to the text', () =>
      expect(files('word '.repeat(40_000), 2)).toEqual([]));
  });

  it('bounds, deduplicates and validates optional artifact operations', () => {
    const view = run();
    view.snapshot!.artifacts = [
      artifact,
      artifact,
      { ...artifact, artifactId: 'bad', filename: '../secret' },
    ];
    const plan = makeSlackPlan(view);
    expect(plan.parts.filter((part) => part.kind === 'artifact')).toEqual([
      {
        operationId: 'run-12345678:artifact:0',
        kind: 'artifact',
        required: false,
        artifactId: artifact.artifactId,
        text: artifact.filename,
      },
    ]);
    expect(plan.parts.find((part) => part.operationId.endsWith(':artifact-status'))?.required).toBe(
      false,
    );
    expect(
      plan.parts.find((part) => part.operationId.endsWith(':artifact-unavailable')),
    ).toBeDefined();
    for (const filename of ['../x', 'a\\b', 'a\u0000b', 'a\u200eb']) {
      expect(validArtifact({ ...artifact, filename })).toBe(false);
    }
    expect(validArtifact({ ...artifact, bytes: 50 * 1024 * 1024 + 1 })).toBe(false);
    expect(validArtifact({ ...artifact, sha256: 'A'.repeat(64) })).toBe(false);
  });
});

describe('accounting and actor-lane summary', () => {
  it('never presents partial costs or malformed values as the run total', () => {
    const accounting = {
      status: 'available',
      currency: 'USD',
      amount: '0.05',
      basis: 'provider_reported',
      coverage: 'complete',
      reason: 'priced',
      calls: [],
    } as const;
    expect(accountingPriceDescription({ ...accounting, calls: [] })).toBe('$0.05');
    expect(
      accountingPriceDescription({ ...accounting, basis: 'application_billing', calls: [] }),
    ).toBe('$0.05');
    for (const value of ['-1', 'NaN', '1e8', '1\n<!here>', '00.1']) {
      expect(accountingPriceDescription({ ...accounting, amount: value, calls: [] })).toBe(
        'Cost unavailable',
      );
    }
    expect(accountingPriceDescription({ ...accounting, coverage: 'partial', calls: [] })).toBe(
      'Cost unavailable',
    );
  });

  it('shows a complete thread cost as a plain amount and qualifies partial tokens', () => {
    const view = run();
    view.sequence = 3;
    view.snapshot!.summary = {
      version: 1,
      scope: 'actor_lane',
      includesCurrent: true,
      throughSequence: 3,
      expectedRuns: 3,
      observedRuns: 3,
      priorRuns: 2,
      costUSD: { coverage: 'complete', coveredRuns: 3, value: '0.12', basis: 'provider_reported' },
      elapsedMs: { coverage: 'complete', coveredRuns: 3, value: 4200 },
      tokens: {
        coverage: 'partial',
        coveredRuns: 2,
        knownValue: { inputTokens: 90, outputTokens: 30, totalTokens: 120 },
      },
    };
    const text = makeSlackPlan(view, false, 100, { telemetryFooter: true }).parts[0].text;
    expect(text).toContain('Your thread · 3 runs · $0.12 · 4.2s processing');
    expect(text).toContain('at least 120 tokens (2 of 3 runs counted)');
    expect(text).not.toContain('USD');
    expect(text).not.toContain('provider reported');
  });

  it('qualifies partial thread totals and only renders backend-authorized session URLs', () => {
    const view = run();
    view.sequence = 3;
    view.snapshot!.summary = {
      version: 1,
      scope: 'actor_lane',
      includesCurrent: true,
      throughSequence: 3,
      expectedRuns: 3,
      observedRuns: 2,
      priorRuns: 1,
      costUSD: {
        coverage: 'partial',
        coveredRuns: 2,
        knownValue: '0.04',
        basis: 'application_billing',
      },
      elapsedMs: { coverage: 'partial', coveredRuns: 1, knownValue: 5000 },
      tokens: { coverage: 'unavailable', coveredRuns: 0 },
      session: { url: 'https://chat.example.com/c/session' },
    };
    const part = makeSlackPlan(view, false, 100, { telemetryFooter: true }).parts[0];
    expect(part.text).toContain('at least $0.04 (2 of 3 runs priced)');
    expect(part.text).toContain('at least 5.0s processing (1 of 3 runs timed)');
    expect(part.text).not.toContain('application billing');
    expect(part.text).toContain('tokens unavailable');
    const context = durableSlackMessage(part, rendererVersion).blocks?.find(
      (block) => block.type === 'context',
    );
    expect(JSON.stringify(context)).not.toContain('View session');
    const plan = makeSlackPlan(view, false, 100, { telemetryFooter: true });
    expect(plan.parts.filter((part) => part.traceUrl)).toEqual([
      expect.objectContaining({
        kind: 'message',
        required: false,
        traceUrl: 'https://chat.example.com/c/session',
      }),
    ]);
    expect(
      plan.parts
        .filter((part) => part.required)
        .map((part) => JSON.stringify(part))
        .join(),
    ).not.toContain('https://chat.example.com/c/session');
    expect(JSON.stringify(context)).toContain('at least $0.04');
    view.snapshot!.summary.throughSequence = 4;
    expect(makeSlackPlan(view, false, 100, { telemetryFooter: true }).parts[0].text).toContain(
      'Your thread: totals unavailable',
    );
  });

  it.each([
    'http://example.com/session',
    'https://localhost/session',
    'https://foo.local/session',
    'https://127.0.0.1/session',
    'https://[::1]/session',
    'https://user:secret@example.com/session',
    'https://example.com/session?token=secret',
    'https://example.com/session#secret',
    'https://example.com/evil|mention',
  ])('rejects unsafe session URL %s', (url) => {
    expect(safeSummarySessionURL(url)).toBe(false);
  });

  it('does not repeat one-run totals in the visible footer', () => {
    const view = run();
    view.snapshot!.summary = {
      version: 1,
      scope: 'actor_lane',
      includesCurrent: true,
      throughSequence: 1,
      expectedRuns: 1,
      observedRuns: 1,
      priorRuns: 0,
      costUSD: { coverage: 'unavailable', coveredRuns: 0 },
      elapsedMs: { coverage: 'unavailable', coveredRuns: 0 },
      tokens: { coverage: 'unavailable', coveredRuns: 0 },
    };
    const message = durableSlackMessage(
      makeSlackPlan(view, false, 100, { telemetryFooter: true }).parts[0],
      rendererVersion,
    );
    expect(message.text).toContain('Your thread');
    expect(JSON.stringify(message.blocks)).not.toContain('Your thread');
  });

  it('omits the telemetry footer by default and includes it only when enabled', () => {
    const view = run();
    const defaultMessage = durableSlackMessage(makeSlackPlan(view).parts[0], rendererVersion);
    expect(defaultMessage.text).not.toContain('Cost unavailable');
    expect(defaultMessage.text).not.toContain('Run ');
    expect(defaultMessage.blocks?.some((block) => block.type === 'context')).toBe(false);
    const optIn = durableSlackMessage(
      makeSlackPlan(view, false, 100, { telemetryFooter: true }).parts[0],
      rendererVersion,
    );
    expect(optIn.text).toContain('Cost unavailable');
    expect(optIn.blocks?.some((block) => block.type === 'context')).toBe(true);
  });

  it('adds a Continue in LibreChat link on completed and truncated replies and rejects unsafe URLs', () => {
    const view = run();
    view.conversationUrl = 'https://chat.example.com/c/conv-1';
    const normal = durableSlackMessage(makeSlackPlan(view).parts[0], rendererVersion);
    expect(normal.text).toContain('<https://chat.example.com/c/conv-1|Continue in LibreChat>');
    expect(normal.blocks).toContainEqual({
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: '<https://chat.example.com/c/conv-1|Continue in LibreChat>',
        },
      ],
    });
    const truncated = run();
    truncated.conversationUrl = 'https://chat.example.com/c/conv-2';
    truncated.snapshot!.text = 'word '.repeat(20_000);
    const shortPart = makeSlackPlan(truncated, false, 1).parts[0];
    const shortMessage = durableSlackMessage(shortPart, rendererVersion);
    expect(Buffer.byteLength(shortMessage.text)).toBeLessThanOrEqual(39_000);
    expect(shortMessage.text).toContain('Reply shortened');
    expect(shortMessage.text).toContain(
      '<https://chat.example.com/c/conv-2|Continue in LibreChat>',
    );
    expect(shortMessage.blocks?.at(-1)).toEqual({
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: '<https://chat.example.com/c/conv-2|Continue in LibreChat>',
        },
      ],
    });
    expect(safeConversationURL('http://localhost:3080/c/conv-1')).toBe(true);
    expect(safeConversationURL('http://chat.example.com/c/conv-1')).toBe(false);
    expect(safeConversationURL('https://chat.example.com/admin')).toBe(false);
    expect(safeConversationURL('https://user:pass@chat.example.com/c/conv-1')).toBe(false);
  });

  it('uses plain error copy without em dashes and shows Retry only for transient failures', () => {
    const transient = run();
    transient.snapshot = { status: 'failed', retryable: true, text: '', elapsedMs: 500 };
    const retryMessage = durableSlackMessage(makeSlackPlan(transient).parts[0], rendererVersion);
    expect(retryMessage.text).toMatch(
      /^Something went wrong while generating a reply\. Please try again\. \(code .+\)$/,
    );
    expect(retryMessage.text).not.toContain('\u2014');
    expect(retryMessage.blocks).toContainEqual({
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: 'Retry' },
          action_id: 'channel_run_retry',
          value: JSON.stringify({ runId: transient.runId, revision: transient.revision }),
        },
      ],
    });
    const permanent = run();
    permanent.snapshot = { status: 'failed', text: '', elapsedMs: 500 };
    const permanentMessage = durableSlackMessage(
      makeSlackPlan(permanent).parts[0],
      rendererVersion,
    );
    expect(permanentMessage.text).not.toContain('\u2014');
    expect(permanentMessage.blocks?.some((block) => block.type === 'actions')).toBe(false);
  });
});

describe('presentation boundaries', () => {
  it.each([
    '`__init__ [docs](./README.md)`',
    '``a `tick` __init__ [docs](./README.md)``',
    '```md\n[docs](./README.md) __init__\n```',
    '~~~md\n[docs](./README.md) __init__\n~~~',
    '````md\n``` __init__ [docs](./README.md)\n````',
    '```md\n[docs](./README.md) __init__',
  ])('preserves literal code %s in native blocks and escaped fallback', (code) => {
    expect(safeMrkdwn(code)).toBe(code);
    expect(renderAgentAnswer(code)[0].blocks).toEqual([{ type: 'markdown', text: code }]);
    const document = renderSlackDocument(code);
    expect(JSON.stringify(document)).toContain('__init__');
    expect(JSON.stringify(document)).toContain('[docs](./README.md)');
  });
  it.each(['&'.repeat(12000), '🙂'.repeat(12000), '<'.repeat(12000)])(
    'bounds converted native fallback, including expanding text',
    (answer) => {
      const view = run();
      view.snapshot!.text = answer;
      for (const part of makeSlackPlan(view, true).parts) {
        expect(part.text.length).toBeLessThanOrEqual(40000);
        expect(Buffer.byteLength(part.text)).toBeLessThanOrEqual(39000);
        expect(() => durableSlackMessage(part, rendererVersion)).not.toThrow();
      }
    },
  );
});

it.each([
  ['model_sign_in', 'C1', /did not accept the sign-in.*\(code 89abcdef\)$/],
  ['model_unavailable', 'C1', /owner or an editor of the agent can change it\. \(code 89abcdef\)$/],
  ['model_busy', 'C1', /busy or not reachable\. Try again in a moment\.$/],
  ['not_started_in_time', 'C1', /^This request could not be started\..*Try again later\.$/],
  ['tool_missing', 'C1', /owner or an editor of the agent has to remove or replace it\.$/],
  ['user_key', 'D1', /^Your API key for this agent’s AI provider/],
  ['user_key', 'C1', /^Something went wrong.*so I send it privately\.$/],
  ['insufficient_quota', 'C1', /^Something went wrong.*so I send it privately\.$/],
  ['a_reason_from_a_newer_server', 'D1', /^Something went wrong.*\(code 89abcdef\)$/],
])('words a failed run with %s in %s', (failureCode, channel, sentence) => {
  const failed = run();
  failed.runId = '01234567-0123-4567-89ab-cdef89abcdef';
  failed.admission.externalChannelId = channel;
  failed.snapshot = {
    status: 'failed',
    responseId: 'resp_1',
    failureCode: failureCode as ChannelRunFailureCode,
    text: '',
    elapsedMs: 500,
  };
  const message = durableSlackMessage(makeSlackPlan(failed).parts[0], rendererVersion);
  expect(message.text).toMatch(sentence);
});

it.each([
  ['user_key', 'failed', /^Your API key/, true],
  ['tool_sign_in', 'failed', /needs your sign-in.*Open Acme/, true],
  ['tool_company_sign_in', 'failed', /company sign-in.*Ask the agent in Acme/, true],
  ['tool_company_sign_in', 'completed', /^I answered without.*company sign-in/, true],
  ['insufficient_quota', 'failed', /Acme balance is used up/, false],
  ['terms_not_accepted', 'failed', /Open Acme, accept the terms of service/, false],
  ['TWO_FACTOR_ENROLLMENT_REQUIRED', 'failed', /two-factor authentication in Acme/, false],
  ['model_not_found', 'failed', /not available to you in Acme/, false],
  ['start_refused', 'failed', /Open Acme to check your account/, false],
  ['tool_sign_in', 'completed', /^I answered without a tool that needs your sign-in/, true],
] as const)('tells the sender alone about %s on a %s run', (code, status, sentence, button) => {
  const shared = run();
  shared.admission.externalChannelId = 'C1';
  shared.conversationUrl = 'https://chat.example/c/abc';
  shared.snapshot = {
    status,
    responseId: 'resp_1',
    text: '',
    elapsedMs: 500,
    ...(status === 'failed' ? { failureCode: code } : { toolsLeftOut: code }),
  };
  const reason = privateReason(shared, 'Acme');
  expect(reason?.text).toMatch(sentence);
  expect(JSON.stringify(reason?.blocks ?? []).includes(shared.conversationUrl)).toBe(button);
  shared.admission.externalChannelId = 'D1';
  expect(privateReason(shared, 'Acme')).toBeUndefined();
});

it('tells the sender alone what a plugin said about a refused message', () => {
  const refused = run();
  refused.snapshot = {
    status: 'failed',
    responseId: 'resp_1',
    failureCode: 'plugin_refused',
    failureReason: 'Ask <!channel> about *this*.',
    text: '',
    elapsedMs: 500,
  };
  const publicText = () =>
    durableSlackMessage(makeSlackPlan(refused).parts[0], rendererVersion).text;
  refused.admission.externalChannelId = 'C1';
  expect(publicText()).toMatch(/^Something went wrong.*so I send it privately\.$/);
  expect(privateReason(refused, 'Acme')).toEqual({
    text: expect.stringContaining('Ask &lt;!channel&gt; about *this*.'),
    blocks: [
      {
        type: 'section',
        text: { type: 'plain_text', text: expect.stringContaining('Ask <!channel> about *this*.') },
      },
    ],
  });
  refused.admission.externalChannelId = 'D1';
  expect(publicText()).not.toContain('<!channel>');
  expect(publicText()).toContain('about');
});

it('says that a plugin could not check a message', () => {
  const failed = run();
  failed.admission.externalChannelId = 'D1';
  failed.snapshot = {
    status: 'failed',
    responseId: 'resp_1',
    failureCode: 'plugin_check_failed',
    text: '',
    elapsedMs: 500,
  };
  const message = durableSlackMessage(makeSlackPlan(failed).parts[0], rendererVersion);
  expect(message.text).toContain('A plugin could not check this message.');
});

it('handles background_sign_in_required like other personal reasons in channels and direct chats', () => {
  const url = 'https://chat.example/background-sign-in';
  for (const channel of ['C1', 'G1']) {
    const view = run();
    view.admission.externalChannelId = channel;
    view.snapshot = {
      status: 'failed',
      failureCode: 'background_sign_in_required',
      text: '',
      elapsedMs: 100,
    };
    const publicMessage = durableSlackMessage(
      makeSlackPlan(view, false, undefined, { signInUrl: url }).parts[0],
      rendererVersion,
    );
    expect(publicMessage.text).toBe(
      'This request could not be started. The reason is only for you, so I send it privately.',
    );
    expect(publicMessage.text).not.toContain(url);

    const reason = privateReason(view, 'Acme', url);
    expect(reason?.text).toContain('It needs your sign-in to act as you.');
    expect(JSON.stringify(reason?.blocks ?? [])).toContain(`<${url}|Sign in>`);

    const unsafe = privateReason(view, 'Acme', 'javascript:alert(1)');
    expect(unsafe?.text).toContain('It needs your sign-in to act as you.');
    expect(unsafe?.blocks).toBeUndefined();
  }

  const direct = run();
  direct.admission.externalChannelId = 'D1';
  direct.snapshot = {
    status: 'failed',
    failureCode: 'background_sign_in_required',
    text: '',
    elapsedMs: 100,
  };
  const unsafeDirect = durableSlackMessage(
    makeSlackPlan(direct, false, undefined, { signInUrl: 'javascript:alert(1)' }).parts[0],
    rendererVersion,
  );
  expect(unsafeDirect.text).toContain('It needs your sign-in to act as you.');
  expect(unsafeDirect.text).not.toContain('cancelled');
  expect(unsafeDirect.text).not.toContain('javascript:');

  const safeDirect = durableSlackMessage(
    makeSlackPlan(direct, false, undefined, { signInUrl: url }).parts[0],
    rendererVersion,
  );
  expect(safeDirect.text).toContain('It needs your sign-in to act as you.');
  expect(safeDirect.text).toContain(`<${url}|Sign in>`);
  expect(privateReason(direct, 'Acme', url)).toBeUndefined();
});
