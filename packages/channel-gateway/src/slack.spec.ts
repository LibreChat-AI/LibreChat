import { SlackClient, SlackWriteError, validSlackUploadURL } from './slack';

const config = { SLACK_API_BASE_URL: 'http://127.0.0.1:8080/api/', API_CALL_TIMEOUT_MS: 2000 };
const token = 'private-test-token';
const message = { channel: 'C123', text: 'Answer', thread_ts: '123.456' };
const success = (body: object) =>
  new Response(JSON.stringify({ ok: true, ...body }), {
    headers: { 'Content-Type': 'application/json' },
  });
const receipt = () => success({ channel: 'C123', ts: '123.789' });

describe('SlackClient', () => {
  test('retries an uncertain delete at the same address and accepts already absent', async () => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockResolvedValue(
        new Response(JSON.stringify({ ok: false, error: 'message_not_found' }), {
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    await expect(
      new SlackClient(config, undefined, transport).deleteMessage(token, {
        channel: 'C123',
        ts: '123.789',
      }),
    ).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(2);
    for (const [url, init] of transport.mock.calls) {
      expect(url).toBe(`${config.SLACK_API_BASE_URL}chat.delete`);
      expect(new URLSearchParams(String(init?.body)).get('ts')).toBe('123.789');
      expect(String(init?.body)).not.toContain(token);
    }
  });

  test('does not turn a missing message into success for message updates', async () => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockImplementation(
        async () =>
          new Response(JSON.stringify({ ok: false, error: 'message_not_found' }), {
            headers: { 'Content-Type': 'application/json' },
          }),
      );
    await expect(
      new SlackClient(config, undefined, transport).updateMessageOnce(token, {
        ...message,
        ts: '123.789',
      }),
    ).rejects.toBeInstanceOf(SlackWriteError);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  test('does not retry a permanent deletion rejection', async () => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockImplementation(
        async () =>
          new Response(JSON.stringify({ ok: false, error: 'cant_delete_message' }), {
            headers: { 'Content-Type': 'application/json' },
          }),
      );
    await expect(
      new SlackClient(config, undefined, transport).deleteMessage(token, {
        channel: 'C123',
        ts: '123.789',
      }),
    ).rejects.toMatchObject({ outcome: 'permanent' });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  test.each([
    'service_unavailable',
    'request_timeout',
    'team_added_to_org',
    'future_platform_outage',
  ])(
    'treats %s conservatively across creates, idempotent updates and durable writes',
    async (code) => {
      const fixture = () =>
        jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>().mockImplementation(
          async () =>
            new Response(JSON.stringify({ ok: false, error: code }), {
              headers: { 'Content-Type': 'application/json', 'Retry-After': '0.001' },
            }),
        );
      const create = fixture();
      await expect(
        new SlackClient(config, undefined, create).postMessage(token, message),
      ).rejects.toMatchObject({ outcome: 'unknown' });
      expect(create).toHaveBeenCalledTimes(1);
      const update = fixture();
      await expect(
        new SlackClient(config, undefined, update).updateMessage(token, {
          ...message,
          ts: '123.456',
        }),
      ).rejects.toMatchObject({ outcome: 'retryable' });
      expect(update).toHaveBeenCalledTimes(3);
      const durable = fixture();
      await expect(
        new SlackClient(config, undefined, durable).updateMessageOnce(token, {
          ...message,
          ts: '123.456',
        }),
      ).rejects.toMatchObject({ outcome: 'unknown' });
      expect(durable).toHaveBeenCalledTimes(1);
    },
  );
  test('posts once with safe rendering defaults and no token in its body', async () => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(receipt());
    const client = new SlackClient(config, undefined, transport);
    await expect(client.postMessage(token, message)).resolves.toEqual({
      channel: 'C123',
      ts: '123.789',
    });
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0];
    expect(url).toBe(`${config.SLACK_API_BASE_URL}chat.postMessage`);
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${token}`);
    expect(String(init?.body)).toContain('unfurl_links=false');
    expect(String(init?.body)).not.toContain(token);
    expect(init?.redirect).toBe('error');
  });

  test.each([
    ['network', () => Promise.reject(new Error('secret content')), 'unknown'],
    ['5xx', () => Promise.resolve(new Response('secret content', { status: 503 })), 'unknown'],
    [
      'HTTP timeout',
      () => Promise.resolve(new Response('secret content', { status: 408 })),
      'unknown',
    ],
    [
      'HTTP conflict',
      () => Promise.resolve(new Response('secret content', { status: 409 })),
      'unknown',
    ],
    [
      'HTTP too early',
      () => Promise.resolve(new Response('secret content', { status: 425 })),
      'unknown',
    ],
    ['invalid JSON', () => Promise.resolve(new Response('secret content')), 'unknown'],
    [
      'empty successful response',
      () => Promise.resolve(new Response(null, { status: 204 })),
      'unknown',
    ],
    [
      'internal error',
      () => Promise.resolve(success({ ok: false, error: 'internal_error' })),
      'unknown',
    ],
    [
      'rejected',
      () => Promise.resolve(success({ ok: false, error: 'channel_not_found' })),
      'permanent',
    ],
    [
      'HTTP rejection',
      () => Promise.resolve(new Response('secret content', { status: 403 })),
      'permanent',
    ],
    [
      'platform rate limited',
      () =>
        Promise.resolve(
          new Response(JSON.stringify({ ok: false, error: 'ratelimited' }), {
            headers: { 'Content-Type': 'application/json', 'Retry-After': '2' },
          }),
        ),
      'retryable',
    ],
    [
      'rate limited',
      () => Promise.resolve(new Response('', { status: 429, headers: { 'retry-after': '2' } })),
      'retryable',
    ],
    [
      'rate limited without header',
      () => Promise.resolve(new Response('', { status: 429 })),
      'retryable',
    ],
  ])('does not retry a create on %s', async (_name, response, outcome) => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockImplementation(response);
    const warn = jest.fn();
    const client = new SlackClient(config, { warn, info: jest.fn(), error: jest.fn() }, transport);
    await expect(client.postMessage(token, message)).rejects.toMatchObject({ outcome });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(token);
  });

  test('retries only a known update and returns its exact handle', async () => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValue(success({ channel: 'C123', ts: '123.456' }));
    await expect(
      new SlackClient(config, undefined, transport).updateMessage(token, {
        ...message,
        ts: '123.456',
      }),
    ).resolves.toEqual({ channel: 'C123', ts: '123.456' });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  test('retries an idempotent update after a platform rate limit', async () => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, error: 'ratelimited' }), {
          headers: { 'Content-Type': 'application/json', 'Retry-After': '0.001' },
        }),
      )
      .mockResolvedValue(success({ channel: 'C123', ts: '123.456' }));
    await expect(
      new SlackClient(config, undefined, transport).updateMessage(token, {
        ...message,
        ts: '123.456',
      }),
    ).resolves.toEqual({ channel: 'C123', ts: '123.456' });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  test.each(['2', '60'])(
    'preserves platform Retry-After=%s for durable progress without a hidden retry',
    async (seconds) => {
      const transport = jest
        .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockImplementation(
          async () =>
            new Response(JSON.stringify({ ok: false, error: 'ratelimited' }), {
              headers: { 'Content-Type': 'application/json', 'Retry-After': seconds },
            }),
        );
      await expect(
        new SlackClient(config, undefined, transport).updateMessageOnce(token, {
          ...message,
          ts: '123.456',
        }),
      ).rejects.toMatchObject({ outcome: 'retryable', retryAfterMs: Number(seconds) * 1000 });
      expect(transport).toHaveBeenCalledTimes(1);
    },
  );

  test('does not shorten a long retry-after or sleep on the process', async () => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(new Response('', { status: 429, headers: { 'retry-after': '60' } }));
    await expect(
      new SlackClient(config, undefined, transport).reaction(
        token,
        'add',
        'C123',
        '123.456',
        'eyes',
      ),
    ).rejects.toMatchObject({ outcome: 'retryable', retryAfterMs: 60000 });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['network failure', () => Promise.reject(new Error('uncertain')), 'unknown'],
    [
      'internal failure',
      () => Promise.resolve(success({ ok: false, error: 'internal_error' })),
      'unknown',
    ],
    ['HTTP failure', () => Promise.resolve(new Response('', { status: 503 })), 'unknown'],
    [
      'rate limit',
      () => Promise.resolve(new Response('', { status: 429, headers: { 'retry-after': '1' } })),
      'retryable',
    ],
  ])('does not retry durable progress after %s', async (_name, response, outcome) => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockImplementation(response);
    const client = new SlackClient(config, undefined, transport);
    await expect(
      client.updateMessageOnce(token, { ...message, ts: '123.456' }),
    ).rejects.toMatchObject({ outcome });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['add', 'already_reacted'],
    ['remove', 'no_reaction'],
  ] as const)('accepts the idempotent reaction %s state', async (action, error) => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(success({ ok: false, error }));
    await expect(
      new SlackClient(config, undefined, transport).reaction(
        token,
        action,
        'C123',
        '123.456',
        'eyes',
      ),
    ).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  test('invalid/mismatched message receipts are unknown and not replayed', async () => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(success({ channel: 'OTHER', ts: '123.789' }));
    await expect(
      new SlackClient(config, undefined, transport).postMessage(token, message),
    ).rejects.toMatchObject({ outcome: 'unknown' });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  test.each(['invalid_blocks', 'invalid_attachments', 'msg_blocks_too_long'])(
    'uses text fallback only after explicit %s rejection',
    async (error) => {
      const transport = jest
        .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValueOnce(success({ ok: false, error }))
        .mockResolvedValueOnce(receipt());
      await expect(
        new SlackClient(config, undefined, transport).deliverPart(token, {
          ...message,
          blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'Answer' } }],
        }),
      ).resolves.toEqual({ channel: 'C123', ts: '123.789' });
      expect(transport).toHaveBeenCalledTimes(2);
      const fallback = new URLSearchParams(String(transport.mock.calls[1][1]?.body));
      expect(fallback.get('blocks')).toBe('[]');
      expect(fallback.get('text')).toBe(message.text);
    },
  );

  test.each([
    () => Promise.reject(new Error('network failure')),
    () => Promise.resolve(new Response('invalid_blocks')),
    () => Promise.resolve(new Response('msg_blocks_too_long')),
    () => Promise.resolve(success({ ok: false, error: 'internal_error' })),
    () => Promise.resolve(success({ ok: false, error: 'not_in_channel' })),
  ])('never uses rich fallback on ambiguous or unrelated failure %#', async (implementation) => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockImplementation(implementation);
    await expect(
      new SlackClient(config, undefined, transport).deliverPart(token, {
        ...message,
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'Answer' } }],
      }),
    ).rejects.toBeInstanceOf(SlackWriteError);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  test('does not replay a text-only payload or retry uncertain fallback', async () => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(success({ ok: false, error: 'invalid_blocks' }))
      .mockResolvedValueOnce(success({ ok: false, error: 'invalid_blocks' }))
      .mockRejectedValueOnce(new Error('network'));
    const client = new SlackClient(config, undefined, transport);
    await expect(client.deliverPart(token, message)).rejects.toMatchObject({
      code: 'invalid_blocks',
    });
    expect(transport).toHaveBeenCalledTimes(1);
    await expect(
      client.deliverPart(token, { ...message, blocks: [{ type: 'divider' }] }),
    ).rejects.toMatchObject({ outcome: 'unknown' });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  test('rejects a native loader without the Stop subscription', async () => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(
        success({ warnings: ['missing_agent_session_stopped_event_subscription'] }),
      );
    await expect(
      new SlackClient(config, undefined, transport).setSessionStatus(token, {
        channel: 'C123',
        threadTs: '123.456',
        status: 'processing',
      }),
    ).rejects.toMatchObject({ outcome: 'permanent' });
  });

  test.each([
    ['invalid_arguments', 'invalid_arguments'],
    ['private-untrusted-error', 'platform_error'],
  ])('retains only allowlisted diagnostic metadata for %s', async (error, reason) => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(success({ ok: false, error, secret: 'private-provider-payload' }));
    const warn = jest.fn();
    const client = new SlackClient(config, { info: jest.fn(), warn, error: jest.fn() }, transport);
    await expect(
      client.setSessionStatus(token, {
        channel: 'C123',
        threadTs: '123.456',
        status: 'active',
        title: 'private-title',
      }),
    ).rejects.toThrow();
    expect(warn).toHaveBeenCalledWith(
      `slack_api_call_failed:agents.sessions.setStatus:200:${reason}`,
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private-');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(token);
  });

  test('uses no public reply or external response URL for ephemeral and modal writes', async () => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockImplementation(async () => success({}));
    const client = new SlackClient(config, undefined, transport);
    await client.ephemeral(token, { ...message, user: 'U123' });
    await client.openView(token, 'trigger', {
      type: 'modal',
      title: { type: 'plain_text', text: 'Review' },
      blocks: [],
    });
    await client.updateView(
      token,
      'view',
      { type: 'modal', title: { type: 'plain_text', text: 'Review' }, blocks: [] },
      'hash',
    );
    expect(transport.mock.calls.map(([url]) => url)).toEqual(
      ['chat.postEphemeral', 'views.open', 'views.update'].map(
        (method) => config.SLACK_API_BASE_URL + method,
      ),
    );
    expect(String(transport.mock.calls[0][1]?.body)).toContain('user=U123');
  });

  test('cancels before an external write when the fence is already lost', async () => {
    const transport = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
    await expect(
      new SlackClient(config, undefined, transport).postMessage(
        token,
        message,
        AbortSignal.abort(),
      ),
    ).rejects.toBeInstanceOf(SlackWriteError);
    expect(transport).not.toHaveBeenCalled();
  });

  test('returns an allocated ID even for an invalid capability so it can be checkpointed', async () => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(success({ file_id: 'F123', upload_url: 'https://evil.example/upload' }));
    const client = new SlackClient(config, undefined, transport);
    await expect(client.allocateArtifact(token, 'report.csv', 3)).resolves.toEqual({
      fileId: 'F123',
      uploadUrl: 'https://evil.example/upload',
    });
    await expect(
      client.uploadArtifact('https://evil.example/upload', Buffer.from('abc')),
    ).rejects.toMatchObject({ outcome: 'permanent' });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  test('uploads bytes without bot credentials or redirects and validates the final receipt', async () => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(new Response('ok'))
      .mockResolvedValueOnce(success({ files: [{ id: 'F123' }] }));
    const client = new SlackClient(config, undefined, transport);
    await client.uploadArtifact('https://files.slack.com/upload/capability', Buffer.from('abc'));
    expect(new Headers(transport.mock.calls[0][1]?.headers).has('authorization')).toBe(false);
    expect(transport.mock.calls[0][1]?.redirect).toBe('error');
    await expect(
      client.completeArtifact(token, {
        channel: 'C123',
        threadTs: '123.456',
        fileId: 'F123',
        filename: 'file.txt',
      }),
    ).resolves.toBeUndefined();
  });

  test('holds uncertain binary upload and completion without implicit retries', async () => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(success({ files: [{ id: 'OTHER' }] }));
    const client = new SlackClient(config, undefined, transport);
    await expect(
      client.uploadArtifact('https://files.slack.com/upload/capability', Buffer.from('abc')),
    ).rejects.toMatchObject({ outcome: 'unknown' });
    await expect(
      client.completeArtifact(token, {
        channel: 'C123',
        threadTs: '123.456',
        fileId: 'F123',
        filename: 'file.txt',
      }),
    ).rejects.toMatchObject({ outcome: 'unknown' });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  test('sends bounded assistant suggested prompts and thread titles', async () => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockImplementation(async () => success({}));
    const client = new SlackClient(config, undefined, transport);
    await client.setSuggestedPrompts(token, {
      channelId: 'D123',
      threadTs: '123.456',
      prompts: [
        { title: 'One', message: 'One' },
        { title: 'Two', message: 'Two' },
        { title: 'Three', message: 'Three' },
        { title: 'Four', message: 'Four' },
        { title: 'Five', message: 'Five' },
      ],
    });
    await client.setSuggestedPrompts(token, {
      channelId: 'D123',
      prompts: [{ title: 'Home', message: 'Home prompt' }],
    });
    await client.setThreadTitle(token, {
      channelId: 'D123',
      threadTs: '123.456',
      title: 'Deployment status',
    });
    expect(transport).toHaveBeenCalledTimes(3);
    const firstBody = new URLSearchParams(String(transport.mock.calls[0][1]?.body));
    expect(String(transport.mock.calls[0][0])).toContain('assistant.threads.setSuggestedPrompts');
    expect(firstBody.get('channel_id')).toBe('D123');
    expect(firstBody.get('thread_ts')).toBe('123.456');
    expect(JSON.parse(firstBody.get('prompts') ?? '[]')).toHaveLength(4);
    const secondBody = new URLSearchParams(String(transport.mock.calls[1][1]?.body));
    expect(secondBody.get('thread_ts')).toBeNull();
    const thirdBody = new URLSearchParams(String(transport.mock.calls[2][1]?.body));
    expect(String(transport.mock.calls[2][0])).toContain('assistant.threads.setTitle');
    expect(thirdBody.get('title')).toBe('Deployment status');
  });

  test('getUserHandle resolves and caches display handle, and suppresses repeats on missing_scope per token', async () => {
    const transport = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(
        success({
          user: {
            id: 'U1',
            name: 'alice_raw',
            profile: { display_name_normalized: '@alice.smith', real_name: 'Alice Smith' },
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, error: 'missing_scope' }), {
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        success({
          user: {
            id: 'U2',
            name: 'bob',
            profile: { display_name_normalized: '' },
          },
        }),
      );
    const client = new SlackClient(config, undefined, transport);
    await expect(client.getUserHandle(token, 'U1')).resolves.toBe('alice.smith');
    // Cached hit for the same token and user does not hit Slack again.
    await expect(client.getUserHandle(token, 'U1')).resolves.toBe('alice.smith');
    expect(transport).toHaveBeenCalledTimes(1);

    // A token lacking users:read degrades to undefined and caches missing_scope for that token only.
    const legacyToken = 'legacy-token-without-users-read';
    await expect(client.getUserHandle(legacyToken, 'U2')).resolves.toBeUndefined();
    await expect(client.getUserHandle(legacyToken, 'U3')).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(2);

    // Another token with users:read still resolves normally.
    await expect(client.getUserHandle(token, 'U2')).resolves.toBe('bob');
    expect(transport).toHaveBeenCalledTimes(3);
  });
});

describe('validSlackUploadURL', () => {
  test.each(['https://files.slack.com/upload?q=capability', 'http://127.0.0.1:8080/upload'])(
    'allows the existing production/fixture boundary: %s',
    (url) => {
      expect(validSlackUploadURL(url, config.SLACK_API_BASE_URL)).toBe(true);
    },
  );
  test.each([
    'https://files.slack.com.evil.example/a',
    'https://files.slack.com:8443/a',
    'https://user:pass@files.slack.com/a',
    'https://files.slack.com/a#fragment',
    'http://localhost:8080/a',
    'http://127.0.0.1:9999/a',
    'https://10.0.0.1/a',
    'ftp://files.slack.com/a',
  ])('rejects %s', (url) => {
    expect(validSlackUploadURL(url, config.SLACK_API_BASE_URL)).toBe(false);
  });
});

describe('SlackClient.getUserInfo and listThreadReplies metadata', () => {
  test('caches sanitized display names/handles per token, strips PII, and degrades on missing_scope', async () => {
    const calls: Array<{ url: string; auth: string | null; user: string | null }> = [];
    const transport: typeof fetch = async (input, init) => {
      const body = new URLSearchParams(String(init?.body ?? ''));
      const headers = new Headers(init?.headers);
      const auth = headers.get('authorization');
      calls.push({ url: String(input), auth, user: body.get('user') });
      if (auth === 'Bearer xoxb-no-scope') {
        return new Response(JSON.stringify({ ok: false, error: 'missing_scope' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (body.get('user') === 'U_MISSING') {
        return new Response(JSON.stringify({ ok: false, error: 'user_not_found' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          user: {
            id: body.get('user'),
            name: '@alice\n',
            real_name: 'Alice Real',
            is_bot: false,
            profile: {
              display_name_normalized: 'Alice\u0007  Chen',
              email: 'alice@secret.example',
              phone: '+1-555-0100',
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };
    const slack = new SlackClient(config, undefined, transport);

    const [first, concurrent] = await Promise.all([
      slack.getUserInfo('xoxb-valid', 'U100'),
      slack.getUserInfo('xoxb-valid', 'U100'),
    ]);
    expect(first).toEqual({
      ok: true,
      user: { id: 'U100', displayName: 'Alice Chen', handle: 'alice' },
    });
    expect(concurrent).toEqual(first);
    expect(JSON.stringify(first)).not.toContain('secret.example');
    expect(calls).toHaveLength(1);

    // Subsequent call uses cache; different token isolates cache cleanly.
    expect(await slack.getUserInfo('xoxb-valid', 'U100')).toEqual(first);
    expect(calls).toHaveLength(1);

    expect(await slack.getUserInfo('xoxb-no-scope', 'U100')).toEqual({
      ok: false,
      reason: 'missing_scope',
    });
    expect(await slack.getUserInfo('xoxb-no-scope', 'U200')).toEqual({
      ok: false,
      reason: 'missing_scope',
    });
    // Second lookup under the missing-scope token short-circuits without hitting Slack again.
    expect(calls).toHaveLength(2);

    // A rotated/reconnected token bypasses the old token's missing_scope cache immediately.
    expect(await slack.getUserInfo('xoxb-reconnected', 'U100')).toEqual(first);
    expect(calls).toHaveLength(3);

    expect(await slack.getUserInfo('xoxb-valid', 'U_MISSING')).toEqual({
      ok: false,
      reason: 'not_found',
    });
  });

  test('parses bot display names, attachment filenames, and oldest cursor in listThreadReplies', async () => {
    const seen = new URLSearchParams();
    const slack = new SlackClient(config, undefined, async (_input, init) => {
      for (const [k, v] of new URLSearchParams(String(init?.body ?? ''))) seen.set(k, v);
      return new Response(
        JSON.stringify({
          ok: true,
          has_more: false,
          messages: [
            {
              ts: '1.001',
              user: 'U1',
              text: 'See report',
              files: [{ name: 'q4.csv' }, { title: 'notes.txt' }],
            },
            {
              ts: '1.002',
              bot_id: 'B1',
              bot_profile: { name: 'Deploy Bot' },
              text: 'Build passed',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    const page = await slack.listThreadReplies('xoxb-valid', {
      channel: 'C1',
      ts: '1.001',
      oldest: '1.000',
      latest: '1.005',
    });
    expect(seen.get('oldest')).toBe('1.000');
    expect(seen.get('latest')).toBe('1.005');
    expect(page.messages).toEqual([
      { ts: '1.001', user: 'U1', text: 'See report', fileNames: ['q4.csv', 'notes.txt'] },
      { ts: '1.002', bot_id: 'B1', botName: 'Deploy Bot', text: 'Build passed' },
    ]);
  });

  test('downloadFile enforces host allowlist, follows validated Slack redirects, blocks token leaks, and detects missing_scope HTML/redirects', async () => {
    const warn = jest.fn();
    const logger = { info: jest.fn(), warn, error: jest.fn() };
    const calls: Array<{ url: string; auth: string | null; redirect?: RequestRedirect }> = [];
    const transport = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>(
      async (input, init) => {
        const url = String(input);
        calls.push({
          url,
          auth: new Headers(init?.headers).get('authorization'),
          redirect: init?.redirect,
        });
        if (url === 'https://files.slack.com/files-pri/T1-F1/chart.png') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://files-origin.slack.com/files-pri/T1-F1/chart.png' },
          });
        }
        if (url === 'https://files-origin.slack.com/files-pri/T1-F1/chart.png') {
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        }
        if (url === 'https://files.slack.com/files-pri/T1-F2/login.png') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://acme.slack.com/?redir=%2Ffiles' },
          });
        }
        if (url === 'https://files.slack.com/files-pri/T1-F3/evil.png') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://attacker.example/steal' },
          });
        }
        if (url === 'https://files.slack.com/files-pri/T1-F4/html-login.png') {
          return new Response('<!DOCTYPE html><html><title>Sign in</title></html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (url === 'https://files.slack.com/files-pri/T1-F5/huge.png') {
          return new Response(new Uint8Array(64), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        }
        return new Response(null, { status: 404 });
      },
    );
    const slack = new SlackClient(config, logger, transport);

    // Valid Slack file redirect sends bot token only to validated Slack file hosts.
    const ok = await slack.downloadFile(
      token,
      'https://files.slack.com/files-pri/T1-F1/chart.png',
      1024,
      undefined,
      'image/png',
    );
    expect(ok).toEqual({ ok: true, bytes: Buffer.from([1, 2, 3, 4]), contentType: 'image/png' });
    expect(calls.every((entry) => entry.redirect === 'manual')).toBe(true);

    // Workspace login redirect maps to missing_scope without forwarding bot token.
    expect(
      await slack.downloadFile(token, 'https://files.slack.com/files-pri/T1-F2/login.png', 1024),
    ).toEqual({ ok: false, reason: 'missing_scope' });
    expect(calls.some((entry) => entry.url.includes('acme.slack.com'))).toBe(false);

    // External redirect is blocked without leaking bot token or URL in logs.
    expect(
      await slack.downloadFile(token, 'https://files.slack.com/files-pri/T1-F3/evil.png', 1024),
    ).toEqual({ ok: false, reason: 'download_failed' });
    expect(calls.some((entry) => entry.url.includes('attacker.example'))).toBe(false);
    expect(warn).toHaveBeenCalledWith('slack_file_redirect_blocked');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(token);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('attacker.example');

    // Non-Slack initial URL is refused before fetch.
    expect(await slack.downloadFile(token, 'https://evil.example/a.png', 1024)).toEqual({
      ok: false,
      reason: 'download_failed',
    });

    // HTML login page returned with 200 maps to missing_scope.
    expect(
      await slack.downloadFile(
        token,
        'https://files.slack.com/files-pri/T1-F4/html-login.png',
        1024,
        undefined,
        'image/png',
      ),
    ).toEqual({ ok: false, reason: 'missing_scope' });

    // Streaming size cap aborts oversized files cleanly.
    expect(
      await slack.downloadFile(token, 'https://files.slack.com/files-pri/T1-F5/huge.png', 16),
    ).toEqual({ ok: false, reason: 'too_large' });
  });
});
