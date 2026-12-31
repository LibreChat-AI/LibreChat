import { DEFAULT_CHANNEL_GATEWAY_POLICY } from 'librechat-data-provider';
import type { ResponseReviewDecision } from 'librechat-data-provider';
import type { ChannelBundle, Review } from './types';
import type { ReviewInteraction } from './review';
import {
  ReviewFlow,
  approvalCardMessage,
  formatToolArguments,
  nativeDecision,
  reviewModal,
  simpleChoices,
  simpleToolApproval,
} from './review';
import { ServiceError } from './transport';
import { ChannelClient } from './client';
import { loadConfig } from './config';
import { SlackClient } from './slack';

const config = loadConfig({
  CHANNEL_SERVICE_TOKEN: 'test-service',
  CHANNEL_TENANT_ID: 'tenant',
  CHANNEL_ID: 'binding',
});
const bundle: ChannelBundle = {
  delivery: { maxDeliveryParts: 100 },
  gateway: { version: 1, ...DEFAULT_CHANNEL_GATEWAY_POLICY },
  channel: {
    channelId: 'binding',
    tenantId: 'tenant',
    agentId: 'agent',
    createdBy: 'owner',
    type: 'slack',
    status: 'active',
    credentialMode: 'per_user',
    revision: 'r1',
    slack: { teamId: 'T1', appId: 'A1', botUserId: 'B1' },
  },
  agent: { id: 'agent' },
  credentials: { botToken: 'test-bot' },
};
const ref = () => ({
  runId: 'run',
  revision: 'r1',
  actionId: 'action',
  channelId: 'C1',
  actorId: 'U1',
  expiresAt: Date.now() + 60000,
});
const interaction = (): ReviewInteraction => ({
  teamId: 'T1',
  appId: 'A1',
  actorId: 'U1',
  channelId: 'C1',
  triggerId: 'trigger',
});
const action = (expiresAt = Date.now() + 60000): NonNullable<Review['pendingAction']> => ({
  actionId: 'action',
  expiresAt,
  payload: {
    type: 'tool_approval',
    action_requests: [{ name: 'read_data', arguments: { table: 'public' }, tool_call_id: 'call' }],
    review_configs: [
      { action_name: 'read_data', tool_call_id: 'call', allowed_decisions: ['approve', 'reject'] },
    ],
  },
});
const question = (expiresAt = Date.now() + 60000): NonNullable<Review['pendingAction']> => ({
  actionId: 'action',
  expiresAt,
  payload: {
    type: 'ask_user_question',
    question: {
      question: 'Which one?',
      options: [
        { label: 'One', value: 'first' },
        { label: 'Two', value: 'second' },
      ],
    },
  },
});
const json = (body: object) =>
  new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
const receipt = () =>
  json({ responseId: 'resp_one', actionId: 'action', intentId: 'intent', status: 'queued' });
function setup(gatewayConfig = config) {
  const backend = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
  const slack = jest
    .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
    .mockImplementation(async () => json({ ok: true, view: { id: 'view' } }));
  return {
    backend,
    slack,
    flow: new ReviewFlow(
      new ChannelClient(gatewayConfig, backend),
      new SlackClient(gatewayConfig, undefined, slack),
    ),
  };
}
const approvalValues = { tool_0: { decision: { selected_option: { value: 'approve' } } } };
function submission(reference = ref()): ReviewInteraction {
  return {
    ...interaction(),
    view: {
      callbackId: 'channel_native_review',
      privateMetadata: JSON.stringify(reference),
      values: approvalValues,
    },
  };
}

describe('native review rendering and validation', () => {
  test('tool arguments are shown only in a plain-text private modal', () => {
    const reference = ref();
    const modal = reviewModal(reference, action(reference.expiresAt));
    expect(JSON.stringify(modal)).toContain('Arguments:');
    expect(JSON.stringify(modal)).not.toContain('mrkdwn');
    expect(nativeDecision(action(), approvalValues)).toEqual({
      actionId: 'action',
      decisions: [{ tool_call_id: 'call', decision: 'approve', scope: 'once' }],
    });
  });
  test('does not invent unsupported approval decisions', () => {
    const pending = action();
    if (pending.payload.type !== 'tool_approval') throw new Error();
    pending.payload.review_configs[0].allowed_decisions = ['edit', 'respond'];
    expect(reviewModal(ref(), pending)).toBeNull();
    expect(() => nativeDecision(pending, approvalValues)).toThrow();
  });
  test('joins approval configuration by tool call ID, never position', () => {
    const pending = action();
    if (pending.payload.type !== 'tool_approval') throw new Error();
    pending.payload.action_requests.push({
      name: 'read_data',
      arguments: {},
      tool_call_id: 'second',
    });
    pending.payload.review_configs.unshift({
      action_name: 'read_data',
      tool_call_id: 'second',
      allowed_decisions: ['reject'],
    });
    expect(() =>
      nativeDecision(pending, {
        ...approvalValues,
        tool_1: { decision: { selected_option: { value: 'approve' } } },
      }),
    ).toThrow('not allowed');
  });
  test('uses ordinal values but sends the original answer', () => {
    const pending = question();
    expect(simpleChoices(pending)).toBe(true);
    expect(
      nativeDecision(pending, { question_0: { choice: { selected_option: { value: '1' } } } }),
    ).toEqual({ actionId: 'action', answer: 'second' });
    expect(() =>
      nativeDecision(pending, { question_0: { choice: { selected_option: { value: '-1' } } } }),
    ).toThrow();
  });
  test('cannot submit a written and selected answer or repeated single choice', () => {
    expect(() =>
      nativeDecision(question(), {
        question_0_text: { answer: { value: 'text' } },
        question_0: { choice: { selected_option: { value: '0' } } },
      }),
    ).toThrow();
    expect(() =>
      nativeDecision(question(), {
        question_0: { choice: { selected_options: [{ value: '0' }, { value: '1' }] } },
      }),
    ).toThrow();
  });
  test('supports multiple independently keyed questions and multiple selections', () => {
    const pending: NonNullable<Review['pendingAction']> = {
      actionId: 'action',
      expiresAt: ref().expiresAt,
      payload: {
        type: 'ask_user_question',
        question: { question: 'First' },
        questions: [
          { id: 'a', question: 'First' },
          {
            id: 'b',
            question: 'Select',
            multiSelect: true,
            options: [
              { label: '1', value: 'one' },
              { label: '2', value: 'two' },
            ],
          },
        ],
      },
    };
    expect(
      nativeDecision(pending, {
        question_0_text: { answer: { value: 'hello' } },
        question_1: { choice: { selected_options: [{ value: '0' }, { value: '1' }] } },
      }),
    ).toEqual({ actionId: 'action', answers: { a: 'hello', b: 'one, two' } });
    expect(simpleChoices(pending)).toBe(false);
  });
  test('oversized content uses browser fallback instead of truncating a decision', () => {
    const pending = action();
    if (pending.payload.type !== 'tool_approval') throw new Error();
    pending.payload.action_requests[0].arguments = 'a'.repeat(3000);
    expect(reviewModal(ref(), pending)).toBeNull();
  });
});

describe('actor-bound review handling', () => {
  test('propagates the acknowledgement deadline through authorized requests', async () => {
    const { backend, flow } = setup();
    const reference = ref();
    const controller = new AbortController();
    backend
      .mockResolvedValueOnce(
        json({ actionId: 'action', pendingAction: action(reference.expiresAt) }),
      )
      .mockResolvedValueOnce(receipt());
    await flow.submit(submission(reference), bundle, controller.signal);
    const signals = backend.mock.calls.map(([, init]) => init?.signal);
    expect(signals).toHaveLength(2);
    controller.abort();
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
  });

  test('private choice uses the exact authorized option and actor', async () => {
    const { backend, flow } = setup();
    const reference = ref();
    backend
      .mockResolvedValueOnce(
        json({ actionId: 'action', pendingAction: question(reference.expiresAt) }),
      )
      .mockResolvedValueOnce(receipt());
    await flow.choice(JSON.stringify({ ...reference, choice: 1 }), interaction(), bundle);
    expect(JSON.parse(String(backend.mock.calls[1][1]?.body))).toMatchObject({
      actor: { externalUserId: 'U1' },
      externalChannelId: 'C1',
      decision: { actionId: 'action', answer: 'second' },
    });
  });

  test.each([409, 403, 404, 410])(
    'stale private choice read %i sends a private unavailable notice',
    async (status) => {
      const { backend, slack, flow } = setup();
      backend.mockResolvedValueOnce(new Response('{}', { status }));
      await expect(
        flow.choice(JSON.stringify({ ...ref(), choice: 1 }), interaction(), bundle),
      ).resolves.toBeUndefined();
      expect(backend).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(slack.mock.calls)).toContain('unavailable');
    },
  );

  test('a concurrent decision conflict is unavailable while unexpected failures still propagate', async () => {
    const { backend, slack, flow } = setup();
    const reference = ref();
    backend
      .mockResolvedValueOnce(
        json({ actionId: 'action', pendingAction: question(reference.expiresAt) }),
      )
      .mockResolvedValueOnce(new Response('{}', { status: 409 }));
    await flow.choice(JSON.stringify({ ...reference, choice: 1 }), interaction(), bundle);
    expect(JSON.stringify(slack.mock.calls)).toContain('unavailable');
    backend.mockResolvedValueOnce(new Response('{}', { status: 503 }));
    await expect(
      flow.choice(JSON.stringify({ ...reference, choice: 1 }), interaction(), bundle),
    ).rejects.toThrow();
  });

  test('batch headings are preserved and oversized headings fall back to the browser', () => {
    const pending = question();
    if (pending.payload.type !== 'ask_user_question') throw new Error();
    pending.payload.questions = [{ id: 'env', header: 'Environment', ...pending.payload.question }];
    expect(JSON.stringify(reviewModal(ref(), pending))).toContain('Environment');
    const prompt = pending.payload.question;
    pending.payload.questions = Array.from({ length: 20 }, (_, i) => ({
      id: String(i),
      header: 'Environment',
      description: 'Context',
      ...prompt,
    }));
    expect(reviewModal(ref(), pending)).toBeNull();
    pending.payload.questions = [{ id: 'env', ...pending.payload.question }];
    pending.payload.questions[0].header = 'x'.repeat(151);
    expect(reviewModal(ref(), pending)).toBeNull();
  });

  test('a choice refused for an empty balance says so privately', async () => {
    const { backend, slack, flow } = setup();
    const reference = ref();
    backend
      .mockResolvedValueOnce(
        json({ actionId: 'action', pendingAction: question(reference.expiresAt) }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'token_balance' }), { status: 429 }),
      );
    await flow.choice(JSON.stringify({ ...reference, choice: 1 }), interaction(), bundle);
    expect(slack).toHaveBeenCalledTimes(1);
    expect(String(slack.mock.calls[0][0])).toContain('chat.postEphemeral');
    const text = new URLSearchParams(String(slack.mock.calls[0][1]?.body)).get('text');
    expect(text).toContain('do not have enough balance');
    expect(text).toContain('was not saved');
  });
  test('a choice button cannot replace an already saved decision', async () => {
    const { backend, flow } = setup();
    const reference = ref();
    backend.mockResolvedValueOnce(
      json({
        actionId: 'action',
        pendingAction: question(reference.expiresAt),
        pendingDecision: { intentId: 'intent', decision: { actionId: 'action', answer: 'first' } },
      }),
    );
    await flow.choice(JSON.stringify({ ...reference, choice: 1 }), interaction(), bundle);
    expect(backend).toHaveBeenCalledTimes(1);
  });

  test('a saved intent cannot be swapped or resurrected', async () => {
    const { backend, flow } = setup();
    const reference = { ...ref(), savedIntentId: 'original' };
    backend.mockResolvedValueOnce(
      json({
        actionId: 'action',
        pendingAction: action(reference.expiresAt),
        pendingDecision: { intentId: 'different', decision: { actionId: 'action', decisions: [] } },
      }),
    );
    expect(await flow.submit(submission(reference), bundle)).toMatchObject({
      response_action: 'update',
      view: { title: { text: 'Review unavailable' } },
    });
    expect(backend).toHaveBeenCalledTimes(1);
  });

  test('stale revision prevents cancellation from reaching the backend', async () => {
    const { backend, flow } = setup();
    await flow.control(
      'channel_run_cancel',
      JSON.stringify({ runId: 'run', revision: 'old' }),
      interaction(),
      bundle,
    );
    expect(backend).not.toHaveBeenCalled();
  });

  test('uses only validated client branding for both modal and private browser recovery labels', async () => {
    const title = 'A'.repeat(40);
    const branding = (APP_TITLE: string) =>
      loadConfig({
        CHANNEL_SERVICE_TOKEN: config.CHANNEL_SERVICE_TOKEN,
        CHANNEL_TENANT_ID: config.CHANNEL_TENANT_ID,
        CHANNEL_ID: config.CHANNEL_ID,
        APP_TITLE,
      });
    for (const invalid of ['A'.repeat(41), 'A'.repeat(76)])
      expect(() => branding(invalid)).toThrow('APP_TITLE');
    const { backend, slack, flow } = setup(branding(title));
    const reference = ref();
    backend.mockResolvedValueOnce(
      json({
        url: 'https://chat.example/review',
        actionId: 'action',
        pendingAction: action(reference.expiresAt),
      }),
    );
    slack.mockResolvedValueOnce(json({ ok: false, error: 'invalid_arguments' }));
    await flow.control(
      'channel_native_write',
      JSON.stringify({ runId: 'run', revision: 'r1' }),
      interaction(),
      bundle,
    );
    expect(slack).toHaveBeenCalledTimes(2);
    const modal = new URLSearchParams(String(slack.mock.calls[0][1]?.body)).get('view')!;
    const fallback = new URLSearchParams(String(slack.mock.calls[1][1]?.body));
    expect(modal).toContain('Open in ' + title);
    expect(fallback.get('blocks')).toContain('Review in ' + title);
    expect(fallback.get('text')).toContain(title);
    expect(('Open in ' + title).length).toBeLessThanOrEqual(75);
    expect(('Review in ' + title).length).toBeLessThanOrEqual(75);
  });

  test('opens the modal only after actor-authorized lookup', async () => {
    const { backend, slack, flow } = setup();
    const reference = ref();
    backend.mockResolvedValueOnce(
      json({
        url: 'https://chat.example/review',
        actionId: 'action',
        pendingAction: action(reference.expiresAt),
      }),
    );
    await flow.control(
      'channel_native_write',
      JSON.stringify({ runId: 'run', revision: 'r1' }),
      interaction(),
      bundle,
    );
    const request = JSON.parse(String(backend.mock.calls[0][1]?.body));
    expect(request).toEqual({
      actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
      revision: 'r1',
      externalChannelId: 'C1',
    });
    expect(String(slack.mock.calls[0][0])).toContain('views.open');
  });
  test.each(['teamId', 'appId'] as const)('foreign %s never reaches backend', async (field) => {
    const { backend, flow } = setup();
    const wrong = interaction();
    wrong[field] = 'foreign';
    await expect(
      flow.control(
        'channel_run_review',
        JSON.stringify({ runId: 'run', revision: 'r1' }),
        wrong,
        bundle,
      ),
    ).rejects.toThrow();
    expect(backend).not.toHaveBeenCalled();
  });
  test('foreign actor metadata never reaches backend', async () => {
    const { backend, flow } = setup();
    expect(await flow.submit(submission({ ...ref(), actorId: 'other' }), bundle)).toMatchObject({
      response_action: 'update',
      view: { title: { text: 'Review unavailable' } },
    });
    expect(backend).not.toHaveBeenCalled();
  });
  test('expired or changed action cannot be submitted', async () => {
    const { backend, flow } = setup();
    const reference = ref();
    backend.mockResolvedValueOnce(
      json({ actionId: 'other', pendingAction: action(reference.expiresAt) }),
    );
    expect(await flow.submit(submission(reference), bundle)).toMatchObject({
      response_action: 'update',
    });
    expect(backend).toHaveBeenCalledTimes(1);
  });
  test('accepted decision clears modal, without falsely claiming execution', async () => {
    const { backend, slack, flow } = setup();
    const reference = ref();
    backend
      .mockResolvedValueOnce(
        json({ actionId: 'action', pendingAction: action(reference.expiresAt) }),
      )
      .mockResolvedValueOnce(receipt());
    expect(await flow.submit(submission(reference), bundle)).toEqual({ response_action: 'clear' });
    const payload = new URLSearchParams(String(slack.mock.calls[0]?.[1]?.body));
    expect(payload.get('text')).toBe('Tool call approved.');
    expect(payload.get('text')).not.toContain('completed');
  });
  test('saved decision replaces stale editable modal before any retry', async () => {
    const { backend, flow } = setup();
    const reference = ref();
    const saved: ResponseReviewDecision = {
      actionId: 'action',
      decisions: [{ tool_call_id: 'call', decision: 'reject', scope: 'once' }],
    };
    backend.mockResolvedValueOnce(
      json({
        actionId: 'action',
        pendingAction: action(reference.expiresAt),
        pendingDecision: { intentId: 'intent', decision: saved },
      }),
    );
    const result = await flow.submit(submission(reference), bundle);
    expect(result).toMatchObject({
      response_action: 'update',
      view: { submit: { text: 'Retry continuation' } },
    });
    expect(JSON.stringify(result)).toContain('Tool call declined');
    expect(backend).toHaveBeenCalledTimes(1);
  });
  test('retry sends the immutable saved decision, ignoring edited form state', async () => {
    const { backend, flow } = setup();
    const reference = { ...ref(), savedIntentId: 'intent' };
    const saved: ResponseReviewDecision = {
      actionId: 'action',
      decisions: [{ tool_call_id: 'call', decision: 'reject', scope: 'once' }],
    };
    backend
      .mockResolvedValueOnce(
        json({
          actionId: 'action',
          pendingAction: action(reference.expiresAt),
          pendingDecision: { intentId: 'intent', decision: saved },
        }),
      )
      .mockResolvedValueOnce(receipt());
    expect(await flow.submit(submission(reference), bundle)).toEqual({ response_action: 'clear' });
    expect(JSON.parse(String(backend.mock.calls[1][1]?.body)).decision).toEqual(saved);
  });
  test('a decision refused for an empty balance says so, and that it was not saved', async () => {
    const { backend, slack, flow } = setup();
    const reference = ref();
    backend
      .mockResolvedValueOnce(
        json({ actionId: 'action', pendingAction: action(reference.expiresAt) }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'token_balance' }), { status: 429 }),
      );
    const result = await flow.submit(submission(reference), bundle);
    expect(result).toMatchObject({
      response_action: 'update',
      view: { title: { text: 'Not enough balance' } },
    });
    expect(JSON.stringify(result)).toContain('was not saved');
    expect(slack).not.toHaveBeenCalled();
  });
  test('ambiguous submission failure reports uncertainty and no raw error', async () => {
    const { backend, flow } = setup();
    const reference = ref();
    backend
      .mockResolvedValueOnce(
        json({ actionId: 'action', pendingAction: action(reference.expiresAt) }),
      )
      .mockRejectedValueOnce(new Error('private key credentials'));
    const result = await flow.submit(submission(reference), bundle);
    expect(result).toMatchObject({
      response_action: 'update',
      view: { title: { text: 'Submission unconfirmed' } },
    });
    expect(JSON.stringify(result)).not.toContain('private key');
  });
  test('OAuth review falls back to a private configurable link, never posting auth URL', async () => {
    const { backend, slack, flow } = setup();
    backend.mockResolvedValueOnce(json({ actionId: 'oauth', url: 'https://chat.example/review' }));
    await flow.control(
      'channel_run_review',
      JSON.stringify({ runId: 'run', revision: 'r1' }),
      interaction(),
      bundle,
    );
    expect(String(slack.mock.calls[0][0])).toContain('chat.postEphemeral');
    const payload = new URLSearchParams(String(slack.mock.calls[0][1]?.body));
    expect(payload.get('blocks')).toContain('Review in LibreChat');
  });
});

describe('bounded recoverable review presentation', () => {
  test.each([201, 2000])(
    'keeps a %i-character free-text question outside the short input label',
    (size) => {
      const reference = ref();
      const pending = question(reference.expiresAt);
      if (pending.payload.type !== 'ask_user_question') throw new Error();
      pending.payload.question = { question: 'Q'.repeat(size) };
      const modal = reviewModal(reference, pending)!;
      expect(modal.blocks).toContainEqual({
        type: 'section',
        text: { type: 'plain_text', text: 'Q'.repeat(size) },
      });
      expect(modal.blocks.filter((block) => block.type === 'input')).toEqual([
        expect.objectContaining({ label: { type: 'plain_text', text: 'Your answer' } }),
      ]);
    },
  );
  test('a large saved batch has a bounded receipt and retries only the same complete decision', async () => {
    const { backend, slack, flow } = setup();
    const reference = ref();
    const pending = action(reference.expiresAt);
    if (pending.payload.type !== 'tool_approval') throw new Error();
    pending.payload.action_requests = Array.from({ length: 100 }, (_, i) => ({
      name: `tool_${i}`,
      arguments: {},
      tool_call_id: `call_${i}`,
    }));
    const saved: ResponseReviewDecision = {
      actionId: 'action',
      decisions: pending.payload.action_requests.map((call) => ({
        tool_call_id: call.tool_call_id,
        decision: 'reject',
        scope: 'once',
      })),
    };
    const review = {
      url: 'https://chat.example/review',
      actionId: 'action',
      pendingAction: pending,
      pendingDecision: { intentId: 'saved', decision: saved },
    };
    backend.mockImplementation(async () => json(review));
    await flow.control(
      'channel_run_review',
      JSON.stringify({ runId: 'run', revision: 'r1' }),
      interaction(),
      bundle,
    );
    const modal = JSON.parse(
      new URLSearchParams(String(slack.mock.calls[0][1]?.body)).get('view')!,
    );
    expect(modal.blocks.length).toBeLessThanOrEqual(100);
    expect(JSON.stringify(modal.blocks)).toContain('declined: 100');
    const updated = await flow.submit(submission(reference), bundle);
    expect(updated.response_action).toBe('update');
    if (updated.response_action !== 'update') throw new Error();
    expect(updated.view.blocks.length).toBeLessThanOrEqual(99);
    backend.mockReset().mockResolvedValueOnce(json(review)).mockResolvedValueOnce(receipt());
    const savedReference = { ...reference, savedIntentId: 'saved' };
    await flow.submit(submission(savedReference), bundle);
    expect(JSON.parse(String(backend.mock.calls[1][1]?.body)).decision).toEqual(saved);
  });
  test.each(['question', 'tool'] as const)(
    'validation identifies a later invalid %s input',
    async (kind) => {
      const { backend, flow } = setup();
      const reference = ref();
      const pending = action(reference.expiresAt);
      const input = submission(reference);
      if (kind === 'tool') {
        if (pending.payload.type !== 'tool_approval') throw new Error();
        pending.payload.action_requests.push({
          name: 'second',
          arguments: {},
          tool_call_id: 'second',
        });
        pending.payload.review_configs.push({
          action_name: 'second',
          tool_call_id: 'second',
          allowed_decisions: ['approve', 'reject'],
        });
      } else {
        pending.payload = {
          type: 'ask_user_question',
          question: { question: 'First' },
          questions: [
            { id: 'a', question: 'First' },
            { id: 'b', question: 'Second', options: [{ label: 'One', value: 'one' }] },
          ],
        };
        input.view!.values = { question_0_text: { answer: { value: 'first answered' } } };
      }
      backend.mockResolvedValueOnce(json({ actionId: 'action', pendingAction: pending }));
      const result = await flow.submit(input, bundle);
      expect(result.response_action).toBe('errors');
      if (result.response_action !== 'errors') throw new Error();
      expect(Object.keys(result.errors)).toEqual([kind === 'tool' ? 'tool_1' : 'question_1']);
      expect(backend).toHaveBeenCalledTimes(1);
    },
  );
  test('sends a private link for what a tool asks, and none of the question', async () => {
    const { backend, slack, flow } = setup();
    const { expiresAt } = ref();
    const form = {
      server: 'calendar',
      questions: [
        { key: 'q', kind: 'link', message: 'Pay the deposit', url: 'https://pay.example' },
      ],
    };
    const payload = {
      type: 'tool_input',
      id: 'batch',
      requests: [{ tool_call_id: 'c', request: form }],
    };
    backend.mockResolvedValueOnce(
      json({
        url: 'https://chat.example/review',
        actionId: 'action',
        pendingAction: { actionId: 'action', expiresAt, payload },
      }),
    );
    await flow.control(
      'channel_run_review',
      JSON.stringify({ runId: 'run', revision: 'r1' }),
      interaction(),
      bundle,
    );
    expect(slack).toHaveBeenCalledTimes(1);
    expect(String(slack.mock.calls[0][0])).toContain('chat.postEphemeral');
    const sent = new URLSearchParams(String(slack.mock.calls[0][1]?.body));
    expect(sent.get('user')).toBe('U1');
    expect(sent.get('text')).toContain('A tool needs your answer to go on.');
    expect(sent.get('blocks')).toContain('https://chat.example/review');
    expect(sent.toString()).not.toMatch(/deposit|pay\.example/);
  });

  test('a rejected modal open falls back to the actor-private browser link without submitting a decision', async () => {
    const { backend, slack, flow } = setup();
    const reference = ref();
    backend.mockResolvedValueOnce(
      json({
        url: 'https://chat.example/review',
        actionId: 'action',
        pendingAction: action(reference.expiresAt),
      }),
    );
    slack.mockResolvedValueOnce(json({ ok: false, error: 'invalid_arguments' }));
    await flow.control(
      'channel_native_write',
      JSON.stringify({ runId: 'run', revision: 'r1' }),
      interaction(),
      bundle,
    );
    expect(slack.mock.calls.map(([url]) => String(url).split('/').at(-1))).toEqual([
      'views.open',
      'chat.postEphemeral',
    ]);
    const notification = new URLSearchParams(String(slack.mock.calls[1][1]?.body));
    expect(notification.get('user')).toBe('U1');
    expect(notification.get('blocks')).toContain('https://chat.example/review');
    expect(backend).toHaveBeenCalledTimes(1);
  });
});

describe('the form of a tool that asks', () => {
  const form = (expiresAt: number): NonNullable<Review['pendingAction']> => ({
    actionId: 'action',
    expiresAt,
    payload: {
      type: 'tool_input',
      id: 'batch',
      requests: [
        {
          tool_call_id: 'call',
          name: 'book',
          arguments: {},
          round: 1,
          request: {
            server: 'travel',
            questions: [
              {
                key: 'q',
                kind: 'form',
                message: 'Who comes?',
                fields: [
                  { name: 'people', label: 'People', kind: 'number', required: true, max: 12 },
                  { name: 'note', label: 'Note', kind: 'text' },
                ],
              },
            ],
          },
        },
      ],
    },
  });
  const open = (reference: ReturnType<typeof ref>, more: object = {}) =>
    json({
      url: 'https://chat.example/review',
      actionId: 'action',
      pendingAction: form(reference.expiresAt),
      ...more,
    });
  const filled = (people: string, note = '') => ({
    input_0_0_0: { value: { value: people } },
    input_0_0_1: { value: { value: note } },
  });
  const sent = (reference: ReturnType<typeof ref>, values = filled('4')): ReviewInteraction => {
    const { view, ...rest } = submission(reference);
    if (!view) throw new Error('Expected a window');
    return { ...rest, channelId: '', view: { ...view, id: 'V1', hash: 'h1', values } };
  };
  const button = (reference: ReturnType<typeof ref>) =>
    JSON.stringify({ ...reference, decision: 'reject', scope: 'once' });
  const decline = (flow: ReviewFlow, reference: ReturnType<typeof ref>, from = sent(reference)) =>
    flow.decideInline('channel_native_decline', button(reference), from, bundle);
  type Fetch = ReturnType<typeof setup>['backend'];
  const decision = ({ mock }: Fetch) => {
    const call = mock.calls.find(([url]) => String(url).endsWith('/review/decision'));
    return call && JSON.parse(String(call[1]?.body)).decision;
  };
  const shown = ({ mock }: Fetch) =>
    mock.calls
      .filter(([url]) => /views\.(open|update)$/.test(String(url)))
      .map(([, init]) => {
        const body = new URLSearchParams(String(init?.body));
        return { ...Object.fromEntries(body), view: JSON.parse(String(body.get('view'))) };
      });

  test('opens with "Decline" and the way to the page beside each other', async () => {
    const { backend, slack, flow } = setup();
    backend.mockResolvedValueOnce(open(ref()));
    const control = JSON.stringify({ runId: 'run', revision: 'r1' });
    await flow.control('channel_run_review', control, interaction(), bundle);
    expect(slack).toHaveBeenCalledTimes(1);
    const [{ view }] = shown(slack);
    expect(view.submit.text).toBe('Send');
    expect(view.blocks.at(-1).elements).toMatchObject([
      { text: { text: 'Decline' }, action_id: 'channel_native_decline' },
      { text: { text: 'Open in LibreChat' }, url: 'https://chat.example/review' },
    ]);
  });

  test('names the subagent that asks', async () => {
    const { backend, slack, flow } = setup();
    backend.mockResolvedValueOnce(open(ref(), { askingAgent: 'Planner' }));
    const control = JSON.stringify({ runId: 'run', revision: 'r1' });
    await flow.control('channel_run_review', control, interaction(), bundle);
    expect(shown(slack)[0].view.blocks[0].text.text).toBe('Planner: travel is asking');
  });

  test.each<[string, 'submit' | 'decline', string]>([
    ['answer', 'submit', 'Answer received.'],
    ['"Decline"', 'decline', 'You declined to answer.'],
  ])('confirms an %s in the thread the form was opened from', async (_, way, text) => {
    const { backend, slack, flow } = setup();
    const reference = { ...ref(), channelId: 'D1' };
    backend
      .mockResolvedValueOnce(open(reference))
      .mockResolvedValueOnce(open(reference))
      .mockResolvedValueOnce(receipt());
    const control = JSON.stringify({ runId: 'run', revision: 'r1' });
    const from = { ...interaction(), channelId: 'D1', threadTs: '123.456' };
    await flow.control('channel_run_review', control, from, bundle);
    const opened = JSON.parse(shown(slack)[0].view.private_metadata);
    /** Slack names neither the channel nor the thread when a window is sent. */
    if (way === 'submit') await flow.submit(sent(opened), bundle);
    else await decline(flow, opened);
    const said = slack.mock.calls.find(([url]) => String(url).endsWith('chat.postMessage'));
    const body = new URLSearchParams(String(said?.[1]?.body));
    expect(Object.fromEntries(body)).toMatchObject({ channel: 'D1', thread_ts: '123.456', text });
  });

  test('sends what was filled in and closes', async () => {
    const { backend, flow } = setup();
    const reference = ref();
    backend.mockResolvedValueOnce(open(reference)).mockResolvedValueOnce(receipt());
    await expect(flow.submit(sent(reference), bundle)).resolves.toEqual({
      response_action: 'clear',
    });
    expect(decision(backend)).toEqual({
      actionId: 'action',
      inputs: { call: { replies: { q: { action: 'accept', content: { people: 4 } } } } },
    });
  });

  test('stays open and says at the field what is wrong', async () => {
    const { backend, flow } = setup();
    const reference = ref();
    backend.mockResolvedValueOnce(open(reference));
    await expect(flow.submit(sent(reference, filled('20')), bundle)).resolves.toEqual({
      response_action: 'errors',
      errors: { input_0_0_0: 'Enter a number up to 12.' },
    });
    expect(decision(backend)).toBeUndefined();
  });

  test('stays open for an answer the content rules refuse', async () => {
    const { backend, flow } = setup();
    const reference = ref();
    const refused = new Response(JSON.stringify({ error: 'content_filter_block' }), {
      status: 400,
    });
    backend.mockResolvedValueOnce(open(reference)).mockResolvedValueOnce(refused);
    await expect(flow.submit(sent(reference), bundle)).resolves.toEqual({
      response_action: 'errors',
      errors: { input_0_0_0: expect.stringContaining('Your answer was not sent') },
    });
  });

  test('declines without what was typed, and says so in the window', async () => {
    const { backend, slack, flow } = setup();
    const reference = ref();
    backend.mockResolvedValueOnce(open(reference)).mockResolvedValueOnce(receipt());
    await decline(flow, reference, sent(reference, filled('20', 'typed')));
    expect(decision(backend)).toEqual({
      actionId: 'action',
      inputs: { call: { replies: { q: { action: 'decline' } } } },
    });
    expect(shown(slack)).toEqual([
      expect.objectContaining({ view_id: 'V1', hash: 'h1', view: expect.any(Object) }),
    ]);
    const [{ view }] = shown(slack);
    expect(view.blocks[0].text.text).toContain('You declined to answer travel.');
    expect(view).not.toHaveProperty('submit');
  });

  test.each<[string, () => Promise<Response>, string]>([
    ['expired', async () => new Response('{}', { status: 409 }), 'Review unavailable'],
    [
      'refused for an empty balance',
      async () => new Response(JSON.stringify({ error: 'token_balance' }), { status: 429 }),
      'Not enough balance',
    ],
    [
      'unanswered',
      async () => {
        throw new ServiceError(503);
      },
      'Submission unconfirmed',
    ],
  ])('says in the window when a "Decline" was %s', async (_, answer, title) => {
    const { backend, slack, flow } = setup();
    const reference = ref();
    backend.mockResolvedValueOnce(open(reference)).mockImplementationOnce(answer);
    await decline(flow, reference);
    expect(shown(slack)[0].view.title.text).toBe(title);
  });

  test('shows an earlier answer that is already saved instead of declining', async () => {
    const { backend, slack, flow } = setup();
    const reference = ref();
    const saved = {
      actionId: 'action',
      inputs: { call: { replies: { q: { action: 'cancel' } } } },
    };
    const pendingDecision = { intentId: 'saved', decision: saved };
    backend.mockResolvedValueOnce(open(reference, { pendingDecision }));
    await decline(flow, reference);
    expect(decision(backend)).toBeUndefined();
    expect(shown(slack)[0].view.callback_id).toBe('channel_native_review');
    expect(JSON.parse(shown(slack)[0].view.private_metadata).savedIntentId).toBe('saved');
  });

  test('takes "Decline" only from the person it was shown to, and only for a form', async () => {
    const { backend, slack, flow } = setup();
    const reference = ref();
    await decline(flow, reference, { ...sent(reference), actorId: 'U2' });
    expect(backend).not.toHaveBeenCalled();
    expect(shown(slack)[0].view.title.text).toBe('Review unavailable');
    backend.mockResolvedValueOnce(open(reference, { pendingAction: action(reference.expiresAt) }));
    await decline(flow, reference);
    expect(decision(backend)).toBeUndefined();
    await expect(
      flow.decideInline('channel_native_approve_once', button(reference), sent(reference), bundle),
    ).rejects.toThrow('Mismatched');
  });
});

describe('one-click key-value HITL approval cards', () => {
  test('renders plain-text key-value fields, gates Approve for thread on allow_always, and never truncates oversized arguments', () => {
    const reference = ref();
    const pending = action(reference.expiresAt);
    if (pending.payload.type !== 'tool_approval') throw new Error();
    pending.payload.action_requests[0].arguments = {
      table: 'public',
      limit: 25,
      note: '<https://evil.example|spoof>',
    };
    expect(formatToolArguments(pending.payload.action_requests[0].arguments).plainLines).toBe(
      'table: public\nlimit: 25\nnote: <https://evil.example|spoof>',
    );
    expect(simpleToolApproval(pending)).toBe(true);
    const card = approvalCardMessage(
      reference,
      pending,
      'https://chat.example/review',
      'LibreChat',
    );
    expect(card).not.toBeNull();
    expect(JSON.stringify(card)).not.toContain('mrkdwn');
    expect(JSON.stringify(card)).toContain('channel_native_approve_once');
    expect(JSON.stringify(card)).not.toContain('channel_native_approve_session');
    expect(JSON.stringify(card)).toContain('channel_native_decline');
    expect(JSON.stringify(card)).toContain('channel_native_write');

    // Allow-always unlocks Approve for thread on both inline card and modal.
    pending.payload.review_configs[0].allow_always = true;
    const withSession = approvalCardMessage(
      reference,
      pending,
      'https://chat.example/review',
      'LibreChat',
    );
    expect(JSON.stringify(withSession)).toContain('channel_native_approve_session');
    expect(
      nativeDecision(pending, {
        tool_0: { decision: { selected_option: { value: 'approve_session' } } },
      }),
    ).toEqual({
      actionId: 'action',
      decisions: [{ tool_call_id: 'call', decision: 'approve', scope: 'session' }],
    });

    // Oversized arguments refuse inline truncation so the user uses modal or browser.
    pending.payload.action_requests[0].arguments = { query: 'x'.repeat(450) };
    expect(simpleToolApproval(pending)).toBe(false);
    expect(approvalCardMessage(reference, pending, undefined, 'LibreChat')).toBeNull();
    expect(reviewModal(reference, pending)).not.toBeNull();
  });

  test('Review request sends an actor-private ephemeral key-value card for simple tool approvals', async () => {
    const { backend, slack, flow } = setup();
    const reference = ref();
    backend.mockResolvedValueOnce(
      json({
        url: 'https://chat.example/review',
        actionId: 'action',
        pendingAction: action(reference.expiresAt),
      }),
    );
    await flow.control(
      'channel_run_review',
      JSON.stringify({ runId: 'run', revision: 'r1' }),
      { ...interaction(), threadTs: '123.456' },
      bundle,
    );
    expect(String(slack.mock.calls[0][0])).toContain('chat.postEphemeral');
    const body = new URLSearchParams(String(slack.mock.calls[0][1]?.body));
    expect(body.get('user')).toBe('U1');
    expect(body.get('thread_ts')).toBe('123.456');
    expect(body.get('blocks')).toContain('table\\npublic');
    expect(body.get('blocks')).toContain('channel_native_approve_once');
  });

  test('one-click approve/decline submits the authorized decision and replaces the ephemeral card in-place via response_url', async () => {
    const { backend, slack, flow } = setup();
    const reference = ref();
    const pending = action(reference.expiresAt);
    if (pending.payload.type !== 'tool_approval') throw new Error();
    pending.payload.review_configs[0].allow_always = true;
    backend
      .mockResolvedValueOnce(json({ actionId: 'action', pendingAction: pending }))
      .mockResolvedValueOnce(receipt());
    await flow.decideInline(
      'channel_native_approve_session',
      JSON.stringify({ ...reference, decision: 'approve', scope: 'session' }),
      {
        ...interaction(),
        responseUrl: 'https://hooks.slack.com/actions/T1/123/secret',
      },
      bundle,
    );
    expect(JSON.parse(String(backend.mock.calls[1][1]?.body))).toMatchObject({
      actor: { externalUserId: 'U1' },
      decision: {
        actionId: 'action',
        decisions: [{ tool_call_id: 'call', decision: 'approve', scope: 'session' }],
      },
    });
    expect(String(slack.mock.calls[0][0])).toBe('https://hooks.slack.com/actions/T1/123/secret');
    const replaced = JSON.parse(String(slack.mock.calls[0][1]?.body));
    expect(replaced.replace_original).toBe(true);
    expect(replaced.text).toBe('Tool call approved for this thread. (read_data)');
  });

  test('an inline approval refused for an empty balance explains the failure privately', async () => {
    const { backend, slack, flow } = setup();
    const reference = ref();
    backend
      .mockResolvedValueOnce(
        json({ actionId: 'action', pendingAction: action(reference.expiresAt) }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'token_balance' }), { status: 429 }),
      );
    await flow.decideInline(
      'channel_native_approve_once',
      JSON.stringify({ ...reference, decision: 'approve', scope: 'once' }),
      interaction(),
      bundle,
    );
    expect(String(slack.mock.calls[0][0])).toContain('chat.postEphemeral');
    const text = new URLSearchParams(String(slack.mock.calls[0][1]?.body)).get('text');
    expect(text).toContain('do not have enough balance');
    expect(text).toContain('was not saved');
  });

  test.each([
    ['the approval card', 'channel_run_review', action],
    ['the choice buttons', 'channel_run_review', question],
    ['the link to the review', 'channel_native_write', action],
    ['the confirmation after a decision', 'channel_native_approve_once', action],
  ])('keeps %s in a direct chat as a normal message', async (_name, pressed, pending) => {
    const { backend, slack, flow } = setup();
    const reference = { ...ref(), channelId: 'D1' };
    backend
      .mockResolvedValueOnce(
        json({
          url: 'https://chat.example/review',
          actionId: 'action',
          pendingAction: pending(reference.expiresAt),
        }),
      )
      .mockResolvedValueOnce(receipt());
    slack.mockImplementation(async () => json({ ok: true, channel: 'D1', ts: '2.000002' }));
    const press = { ...interaction(), channelId: 'D1', triggerId: undefined };
    if (pressed === 'channel_native_approve_once')
      await flow.decideInline(
        pressed,
        JSON.stringify({ ...reference, decision: 'approve', scope: 'once' }),
        press,
        bundle,
      );
    else
      await flow.control(pressed, JSON.stringify({ runId: 'run', revision: 'r1' }), press, bundle);
    expect(slack.mock.calls.map(([url]) => String(url).split('/').at(-1))).toEqual([
      'chat.postMessage',
    ]);
  });

  const sections = (...lines: string[]) =>
    lines.map((text) => ({ type: 'section', text: { type: 'plain_text', text } }));
  const closed = 'This request is no longer open: it was answered or it ran out.';
  const pressed = () => ({
    ...interaction(),
    channelId: 'D1',
    responseUrl: 'https://hooks.slack.com/actions/T1/123/secret',
    blocks: [...sections('Which one?'), { type: 'actions', elements: [] }],
  });
  const open = (expiresAt: number) =>
    json({ actionId: 'action', pendingAction: question(expiresAt) });
  const gone = () => new Response('{"error":"run_action_unavailable"}', { status: 409 });
  const saved = (expiresAt: number) =>
    json({
      actionId: 'action',
      pendingAction: question(expiresAt),
      pendingDecision: { intentId: 'intent', decision: { actionId: 'action', answer: 'first' } },
    });

  test.each([
    ['answered here', 60000, [open, receipt], ['Which one?', 'Your answer: Two']],
    ['answered elsewhere', 60000, [gone], ['Which one?', closed]],
    ['already decided', 60000, [saved], ['Which one?', closed]],
    ['answered in between', 60000, [open, gone], ['Which one?', closed]],
    ['run out', -1, [], ['Which one?', closed]],
  ])('leaves no button on a question that is %s', async (_name, left, replies, lines) => {
    const { backend, slack, flow } = setup();
    const reference = { ...ref(), channelId: 'D1', expiresAt: Date.now() + left };
    for (const reply of replies) backend.mockResolvedValueOnce(reply(reference.expiresAt));
    await flow.choice(JSON.stringify({ ...reference, choice: 1 }), pressed(), bundle);
    expect(slack).toHaveBeenCalledTimes(1);
    const replaced = JSON.parse(String(slack.mock.calls[0][1]?.body));
    expect(replaced).toMatchObject({ replace_original: true, blocks: sections(...lines) });
    expect(replaced.blocks).toHaveLength(lines.length);
  });

  test('closes the question when its written answer is asked for too late', async () => {
    const { backend, slack, flow } = setup();
    backend.mockResolvedValueOnce(gone());
    await flow.control(
      'channel_native_write',
      JSON.stringify({ runId: 'run', revision: 'r1' }),
      pressed(),
      bundle,
    );
    const replaced = JSON.parse(String(slack.mock.calls[0][1]?.body));
    expect(replaced.blocks).toEqual(sections('Which one?', closed));
  });

  test('confirms a decision made in the window where the direct chat keeps it', async () => {
    const { backend, slack, flow } = setup();
    const reference = { ...ref(), channelId: 'D1' };
    backend
      .mockResolvedValueOnce(
        json({ actionId: 'action', pendingAction: question(reference.expiresAt) }),
      )
      .mockResolvedValueOnce(receipt());
    slack.mockImplementation(async () => json({ ok: true, channel: 'D1', ts: '2.000002' }));
    const sent = {
      ...submission(reference),
      channelId: 'D1',
    };
    sent.view!.values = { question_0: { choice: { selected_option: { value: '1' } } } };
    expect(await flow.submit(sent, bundle)).toEqual({ response_action: 'clear' });
    await new Promise(setImmediate);
    expect(slack.mock.calls.map(([url]) => String(url).split('/').at(-1))).toEqual([
      'chat.postMessage',
    ]);
  });

  test('one-click session approval is rejected when live allow_always is absent', async () => {
    const { backend, slack, flow } = setup();
    const reference = ref();
    backend.mockResolvedValueOnce(
      json({ actionId: 'action', pendingAction: action(reference.expiresAt) }),
    );
    await flow.decideInline(
      'channel_native_approve_session',
      JSON.stringify({ ...reference, decision: 'approve', scope: 'session' }),
      interaction(),
      bundle,
    );
    expect(backend).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(slack.mock.calls)).toContain('unavailable');
  });

  test('falls back to opening the modal when posting an inline approval card fails', async () => {
    const { backend, slack, flow } = setup();
    const reference = ref();
    backend.mockResolvedValueOnce(
      json({
        url: 'https://chat.example/review',
        actionId: 'action',
        pendingAction: action(reference.expiresAt),
      }),
    );
    slack
      .mockResolvedValueOnce(json({ ok: false, error: 'channel_not_found' }))
      .mockResolvedValueOnce(json({ ok: true, view: { id: 'view' } }));
    await flow.control(
      'channel_run_review',
      JSON.stringify({ runId: 'run', revision: 'r1' }),
      interaction(),
      bundle,
    );
    expect(slack.mock.calls.map(([url]) => String(url).split('/').at(-1))).toEqual([
      'chat.postEphemeral',
      'views.open',
    ]);
  });
});
