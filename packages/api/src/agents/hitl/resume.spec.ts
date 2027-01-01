import { ContentTypes as PartTypes } from 'librechat-data-provider';
import {
  ContentTypes,
  GraphEvents,
  StepTypes,
  createContentAggregator,
  type RunStep,
} from '@librechat/agents';
import type { Agents, TMessageContentParts } from 'librechat-data-provider';
import {
  mapToolApprovalResolutions,
  mapAskUserAnswer,
  mapAskUserAnswers,
  getBoundedAskUserAnswerValues,
  serializeAskUserAnswerVariants,
  resolveAskUserQuestionResume,
  findUndecidedToolCalls,
  hasInvalidToolApprovalResolutions,
  resolveResumeValue,
  resolveToolApprovalResume,
  findDisallowedDecisions,
  findIncompleteDecisions,
  createContentIndexOffsetHandlers,
  hydrateResumeRunSteps,
  attachAskUserQuestionAnswer,
  attachAskUserQuestionAnswers,
  attachAskUserQuestionArgs,
  buildResolvedAskUserQuestion,
  appendResolvedAskUserQuestion,
  appendResolvedToolApprovals,
  attachResolvedDecisions,
  attachToolApprovals,
  parseResolvedToolApprovals,
  findAskUserQuestionContentIndex,
  endWithoutFile,
} from './resume';
import { AttachmentObjectNotFoundError } from '~/files/encode/utils';
import { buildToolApprovalPayload } from './__fixtures__/approval';
import { captureChatTurnOrigin } from '~/agents/chat/origin';

describe('mapToolApprovalResolutions', () => {
  test('maps each decision type to the SDK discriminated shape, keyed by tool_call_id', () => {
    const resolutions: Agents.ToolApprovalResolution[] = [
      { tool_call_id: 'a', decision: 'approve' },
      { tool_call_id: 'b', decision: 'reject', reason: 'no' },
      { tool_call_id: 'c', decision: 'edit', editedArguments: { x: 1 } },
      { tool_call_id: 'd', decision: 'respond', responseText: 'done' },
    ];

    expect(mapToolApprovalResolutions(resolutions)).toEqual({
      a: { type: 'approve' },
      b: { type: 'reject', reason: 'no' },
      c: { type: 'edit', updatedInput: { x: 1 } },
      d: { type: 'respond', responseText: 'done' },
    });
  });

  test('defaults missing edit args to {} and missing respond text to "" rather than throwing', () => {
    const resolutions: Agents.ToolApprovalResolution[] = [
      { tool_call_id: 'a', decision: 'edit' },
      { tool_call_id: 'b', decision: 'respond' },
    ];
    expect(mapToolApprovalResolutions(resolutions)).toEqual({
      a: { type: 'edit', updatedInput: {} },
      b: { type: 'respond', responseText: '' },
    });
  });

  test('fails closed (reject) on an unrecognized decision', () => {
    const resolutions = [
      { tool_call_id: 'a', decision: 'nonsense' as Agents.ToolApprovalDecisionType },
    ];
    expect(mapToolApprovalResolutions(resolutions)).toEqual({
      a: { type: 'reject', reason: 'Unrecognized approval decision' },
    });
  });

  test('last write wins when the same tool_call_id appears twice', () => {
    const resolutions: Agents.ToolApprovalResolution[] = [
      { tool_call_id: 'a', decision: 'approve' },
      { tool_call_id: 'a', decision: 'reject' },
    ];
    expect(mapToolApprovalResolutions(resolutions)).toEqual({ a: { type: 'reject' } });
  });
});

describe('mapAskUserAnswer', () => {
  test('passes the answer through unchanged', () => {
    expect(mapAskUserAnswer({ answer: 'staging' })).toEqual({ answer: 'staging' });
  });
});

describe('mapAskUserAnswers', () => {
  it('preserves answers keyed by question id', () => {
    expect(mapAskUserAnswers({ answers: { environment: 'staging', window: '7d' } })).toEqual({
      answers: { environment: 'staging', window: '7d' },
    });
  });
});

describe('serializeAskUserAnswerVariants', () => {
  it('covers every bounded downstream answer-map ordering with the resolution wrapper', () => {
    expect(serializeAskUserAnswerVariants({ second: '456', first: '123' })).toEqual([
      '{"answers":{"second":"456","first":"123"}}',
      '{"answers":{"first":"123","second":"456"}}',
    ]);
  });

  it('does not expand invalid or unbounded answer maps', () => {
    expect(serializeAskUserAnswerVariants(['one'])).toEqual([]);
    expect(
      serializeAskUserAnswerVariants({
        one: '1',
        two: '2',
        three: '3',
        four: '4',
        five: '5',
      }),
    ).toEqual([]);
    expect(
      serializeAskUserAnswerVariants({
        one: 'x'.repeat(16_001),
        two: 'safe',
      }),
    ).toEqual([]);
  });
});

describe('getBoundedAskUserAnswerValues', () => {
  it('excludes oversized batches before content middleware can inspect them', () => {
    expect(
      getBoundedAskUserAnswerValues({
        one: 'x'.repeat(16_001),
        two: 'safe',
      }),
    ).toEqual([]);
  });
});

describe('resolveAskUserQuestionResume', () => {
  const payload: Agents.AskUserQuestionInterruptPayload = {
    type: 'ask_user_question',
    question: { question: 'Where and when?' },
    questions: [
      { id: 'environment', question: 'Where?' },
      { id: 'window', question: 'When?' },
    ],
  };

  test('validates and maps a complete batch', () => {
    expect(
      resolveAskUserQuestionResume(payload, {
        answers: { environment: 'staging', window: '7d' },
      }),
    ).toEqual({ resumeValue: { answers: { environment: 'staging', window: '7d' } } });
  });

  test('rejects missing, unknown, and array-shaped answers', () => {
    expect(resolveAskUserQuestionResume(payload, { answers: { environment: 'staging' } })).toEqual({
      status: 400,
      error: 'Answers are required for every question',
    });
    expect(
      resolveAskUserQuestionResume(payload, {
        answers: { environment: 'staging', window: '7d', region: 'us-east-2' },
      }),
    ).toEqual({ status: 400, error: 'Answers contain an unknown question id' });
    expect(resolveAskUserQuestionResume(payload, { answers: ['staging', '7d'] })).toEqual({
      status: 400,
      error: 'Answers are required for every question',
    });
  });

  test('rejects invalid batches and oversized answers', () => {
    expect(
      resolveAskUserQuestionResume(
        { ...payload, questions: [{ id: 'bad id', question: 'Invalid?' }] },
        { answers: { 'bad id': 'yes' } },
      ),
    ).toEqual({ status: 400, error: 'The pending question batch is invalid' });
    expect(
      resolveAskUserQuestionResume(
        {
          ...payload,
          questions: [{ id: undefined, question: 'Invalid?' }],
        } as unknown as Agents.AskUserQuestionInterruptPayload,
        { answers: { undefined: 'yes' } },
      ),
    ).toEqual({ status: 400, error: 'The pending question batch is invalid' });
    expect(
      resolveAskUserQuestionResume(payload, {
        answers: { environment: 'x'.repeat(16_001), window: '7d' },
      }),
    ).toEqual({ status: 400, error: 'An answer exceeds the maximum length' });
  });

  test('preserves legacy single-answer validation and mapping', () => {
    const legacy = { ...payload, questions: undefined };
    expect(resolveAskUserQuestionResume(legacy, { answer: 'staging' })).toEqual({
      resumeValue: { answer: 'staging' },
    });
    expect(resolveAskUserQuestionResume(legacy, {})).toEqual({
      status: 400,
      error: 'An answer is required',
    });
  });
});

describe('findUndecidedToolCalls', () => {
  const payload: Agents.ToolApprovalInterruptPayload = {
    type: 'tool_approval',
    action_requests: [
      { tool_call_id: 'a', name: 'read', arguments: {} },
      { tool_call_id: 'b', name: 'write', arguments: {} },
    ],
    review_configs: [],
  };

  test('returns the tool_call_ids with no decision', () => {
    expect(findUndecidedToolCalls(payload, [{ tool_call_id: 'a', decision: 'approve' }])).toEqual([
      'b',
    ]);
  });

  test('returns [] when every requested tool call is decided', () => {
    expect(
      findUndecidedToolCalls(payload, [
        { tool_call_id: 'a', decision: 'approve' },
        { tool_call_id: 'b', decision: 'reject' },
      ]),
    ).toEqual([]);
  });

  test('ignores resolutions for tool calls not in the action', () => {
    expect(
      findUndecidedToolCalls(payload, [
        { tool_call_id: 'a', decision: 'approve' },
        { tool_call_id: 'b', decision: 'approve' },
        { tool_call_id: 'z', decision: 'approve' },
      ]),
    ).toEqual([]);
  });
});

describe('hasInvalidToolApprovalResolutions', () => {
  const payload: Agents.ToolApprovalInterruptPayload = {
    type: 'tool_approval',
    action_requests: [
      { tool_call_id: 'a', name: 'read', arguments: {} },
      { tool_call_id: 'b', name: 'write', arguments: {} },
    ],
    review_configs: [],
  };

  test('rejects duplicate decisions for one tool-call id', () => {
    expect(
      hasInvalidToolApprovalResolutions(payload, [
        { tool_call_id: 'a', decision: 'approve' },
        { tool_call_id: 'a', decision: 'reject' },
      ]),
    ).toBe(true);
  });

  test('rejects decisions for a tool call outside the pending batch', () => {
    expect(
      hasInvalidToolApprovalResolutions(payload, [
        { tool_call_id: 'a', decision: 'approve' },
        { tool_call_id: 'foreign', decision: 'approve' },
      ]),
    ).toBe(true);
  });

  test('takes tool access with the yes to a follow and with nothing else', () => {
    const asked = (name: string): Agents.ToolApprovalInterruptPayload => ({
      ...payload,
      action_requests: [{ tool_call_id: 'a', name, arguments: {} }],
    });
    const grant = {
      offerDigest: 'a'.repeat(64),
      expectedRevision: null,
      lifetimeHours: 168,
      allow: {},
      tools: ['web_search'],
    };
    const yes = { tool_call_id: 'a', decision: 'approve' as const };
    for (const access of ['none' as const, 'keep' as const, grant])
      expect(hasInvalidToolApprovalResolutions(asked('subscribe'), [{ ...yes, access }])).toBe(
        false,
      );
    expect(hasInvalidToolApprovalResolutions(asked('write'), [{ ...yes, access: grant }])).toBe(
      true,
    );
    expect(
      hasInvalidToolApprovalResolutions(asked('subscribe'), [
        { ...yes, decision: 'reject', access: grant },
      ]),
    ).toBe(true);
    expect(
      hasInvalidToolApprovalResolutions(asked('subscribe'), [
        { ...yes, access: { ...grant, tools: [] } },
      ]),
    ).toBe(true);
  });

  test('accepts one decision for each requested tool call', () => {
    expect(
      hasInvalidToolApprovalResolutions(payload, [
        { tool_call_id: 'a', decision: 'approve' },
        { tool_call_id: 'b', decision: 'reject' },
      ]),
    ).toBe(false);
  });
});

describe('tool access sent with a decision', () => {
  const payload: Agents.ToolApprovalInterruptPayload = {
    ...buildToolApprovalPayload([{ name: 'subscribe', arguments: '{}', tool_call_id: 'a' }]),
  };
  const sent = (triggered: boolean) => {
    const req = {};
    captureChatTurnOrigin(req, { triggered });
    return req;
  };
  const decisions = [{ tool_call_id: 'a', decision: 'approve' as const, access: 'keep' as const }];

  it('counts from the signed-in person alone', () => {
    expect(resolveResumeValue({ payload }, { decisions }, sent(false))).toHaveProperty(
      'resumeValue',
    );
    expect(resolveResumeValue({ payload }, { decisions }, sent(true))).toMatchObject({
      status: 403,
    });
    expect(resolveResumeValue({ payload }, { decisions })).toMatchObject({ status: 403 });
  });

  it('is taken for a new schedule too, which has nothing to keep yet', () => {
    const schedule: Agents.ToolApprovalInterruptPayload = {
      ...buildToolApprovalPayload([
        { name: 'create_schedule', arguments: '{}', tool_call_id: 'a' },
      ]),
    };
    const answer = (access: 'none' | 'keep', triggered = false) =>
      resolveResumeValue(
        { payload: schedule },
        { decisions: [{ tool_call_id: 'a', decision: 'approve', access }] },
        sent(triggered),
      );
    expect(answer('none')).toHaveProperty('resumeValue');
    expect(answer('keep')).toMatchObject({ status: 400 });
    expect(answer('none', true)).toMatchObject({ status: 403 });
  });

  it('leaves a decision without it to whoever may answer', () => {
    const plain = [{ tool_call_id: 'a', decision: 'approve' as const }];
    expect(resolveResumeValue({ payload }, { decisions: plain }, sent(true))).toHaveProperty(
      'resumeValue',
    );
  });
});

describe('resolveResumeValue', () => {
  const day = {
    replies: { day: { action: 'accept' as const, content: { day: 'Monday' } } },
  };
  const waiting: Agents.HumanInterruptPayload = {
    type: 'tool_input',
    id: 'pause',
    requests: [
      {
        tool_call_id: 'a',
        name: 'book',
        arguments: {},
        round: 1,
        request: {
          server: 'calendar',
          questions: [
            {
              key: 'day',
              kind: 'form',
              message: 'Which day?',
              fields: [{ name: 'day', label: 'Day', kind: 'text', required: true }],
            },
          ],
        },
      },
    ],
  };

  it('reads the field that belongs to the kind of pause', () => {
    const question: Agents.HumanInterruptPayload = {
      type: 'ask_user_question',
      question: { question: 'Where?' },
    };
    const body = { answer: 'staging', inputs: { a: day } };
    expect(resolveResumeValue({ payload: question }, body)).toEqual({
      resumeValue: { answer: 'staging' },
    });
    expect(resolveResumeValue({ payload: waiting }, body)).toEqual({
      resumeValue: { type: 'tool_input', id: 'pause', answers: { a: day } },
    });
    expect(resolveResumeValue({ payload: waiting }, { answer: 'staging' })).toMatchObject({
      status: 400,
    });
  });

  it('refuses decisions that are missing or not a list, and a pause it does not know', () => {
    const approval: Agents.HumanInterruptPayload = {
      type: 'tool_approval',
      action_requests: [{ tool_call_id: 'a', name: 'book', arguments: {} }],
      review_configs: [
        { tool_call_id: 'a', action_name: 'book', allowed_decisions: ['approve', 'reject'] },
      ],
    };
    expect(resolveResumeValue({ payload: approval }, {})).toMatchObject({
      status: 400,
      undecided: ['a'],
    });
    expect(resolveResumeValue({}, {})).toEqual({
      status: 400,
      error: 'Unsupported pending action type',
    });
  });
});

describe('resolveToolApprovalResume', () => {
  const payload: Agents.ToolApprovalInterruptPayload = {
    type: 'tool_approval',
    action_requests: [
      { tool_call_id: 'a', name: 'read', arguments: {} },
      { tool_call_id: 'b', name: 'write', arguments: {} },
    ],
    review_configs: [
      { tool_call_id: 'a', action_name: 'read', allowed_decisions: ['approve', 'reject'] },
      { tool_call_id: 'b', action_name: 'write', allowed_decisions: ['approve', 'reject'] },
    ],
  };

  test('fails closed when a persisted payload contains duplicate call identities', () => {
    const aliased = {
      ...payload,
      action_requests: [payload.action_requests[0], payload.action_requests[0]],
      review_configs: [payload.review_configs[0], payload.review_configs[0]],
    };

    expect(
      resolveToolApprovalResume(aliased, [{ tool_call_id: 'a', decision: 'approve' }]),
    ).toEqual({ status: 400, error: 'Invalid tool approval payload' });
  });

  test.each([null, 'approve', { decision: 'approve' }])(
    'refuses a decision that names no tool call: %j',
    (decision) => {
      const decisions = JSON.parse(JSON.stringify([decision]));

      expect(resolveToolApprovalResume(payload, decisions)).toEqual({
        status: 400,
        error: 'Invalid tool approval decisions',
      });
    },
  );

  test.each([[['not this one']], [{ text: 'not this one' }], [7], [null]])(
    'refuses a reject reason that is not text: %j',
    (reason) => {
      const decisions = JSON.parse(
        JSON.stringify([
          { tool_call_id: 'a', decision: 'approve' },
          { tool_call_id: 'b', decision: 'reject', reason },
        ]),
      );

      expect(resolveToolApprovalResume(payload, decisions)).toEqual({
        status: 400,
        error: 'Invalid tool approval decisions',
      });
    },
  );

  test('keeps a text reject reason', () => {
    expect(
      resolveToolApprovalResume(payload, [
        { tool_call_id: 'a', decision: 'approve' },
        { tool_call_id: 'b', decision: 'reject', reason: 'not this one' },
      ]),
    ).toEqual({
      resumeValue: { a: { type: 'approve' }, b: { type: 'reject', reason: 'not this one' } },
    });
  });

  test('returns the SDK decision map only for a complete unambiguous batch', () => {
    expect(
      resolveToolApprovalResume(payload, [
        { tool_call_id: 'a', decision: 'approve' },
        { tool_call_id: 'b', decision: 'reject' },
      ]),
    ).toEqual({ resumeValue: { a: { type: 'approve' }, b: { type: 'reject' } } });
  });
});

describe('findDisallowedDecisions', () => {
  const payload: Agents.ToolApprovalInterruptPayload = {
    type: 'tool_approval',
    action_requests: [
      { tool_call_id: 'a', name: 'read', arguments: {} },
      { tool_call_id: 'b', name: 'write', arguments: {} },
    ],
    review_configs: [
      { action_name: 'read', tool_call_id: 'a', allowed_decisions: ['approve', 'reject'] },
      { action_name: 'write', tool_call_id: 'b', allowed_decisions: ['reject', 'respond'] },
    ],
  };

  test('returns [] when every decision is permitted by its review config', () => {
    expect(
      findDisallowedDecisions(payload, [
        { tool_call_id: 'a', decision: 'approve' },
        { tool_call_id: 'b', decision: 'respond', responseText: 'x' },
      ]),
    ).toEqual([]);
  });

  test('flags a decision the policy does not allow for that tool', () => {
    // `b` is restricted to reject/respond — approving it must be rejected.
    expect(
      findDisallowedDecisions(payload, [
        { tool_call_id: 'a', decision: 'approve' },
        { tool_call_id: 'b', decision: 'approve' },
      ]),
    ).toEqual(['b']);
  });

  test('fails closed for a tool_call_id with no matching review config', () => {
    expect(findDisallowedDecisions(payload, [{ tool_call_id: 'z', decision: 'approve' }])).toEqual([
      'z',
    ]);
  });
});

describe('findIncompleteDecisions', () => {
  it('flags an edit decision without editedArguments', () => {
    expect(findIncompleteDecisions([{ tool_call_id: 'a', decision: 'edit' }])).toEqual(['a']);
  });

  it('flags an edit decision whose editedArguments is not a plain object', () => {
    expect(
      findIncompleteDecisions([
        {
          tool_call_id: 'a',
          decision: 'edit',
          editedArguments: [] as unknown as Record<string, unknown>,
        },
      ]),
    ).toEqual(['a']);
  });

  it('flags a respond decision without responseText (or empty)', () => {
    expect(findIncompleteDecisions([{ tool_call_id: 'a', decision: 'respond' }])).toEqual(['a']);
    expect(
      findIncompleteDecisions([{ tool_call_id: 'b', decision: 'respond', responseText: '' }]),
    ).toEqual(['b']);
  });

  it('accepts complete edit/respond and ignores approve/reject', () => {
    expect(
      findIncompleteDecisions([
        { tool_call_id: 'a', decision: 'edit', editedArguments: { q: 1 } },
        { tool_call_id: 'b', decision: 'respond', responseText: 'done' },
        { tool_call_id: 'c', decision: 'approve' },
        { tool_call_id: 'd', decision: 'reject', reason: 'no' },
      ]),
    ).toEqual([]);
  });
});

describe('createContentIndexOffsetHandlers', () => {
  const textSeed = (n: number) => Array.from({ length: n }, () => ({ type: 'text' }));
  const makeRecorder = () => {
    const calls: Array<{ event: string; data: unknown }> = [];
    const handler = { handle: (event: string, data: unknown) => void calls.push({ event, data }) };
    return { calls, handler };
  };

  it('returns the input untouched for offset 0 / undefined handlers', () => {
    const { handler } = makeRecorder();
    const handlers = { on_run_step: handler };
    expect(createContentIndexOffsetHandlers(handlers, [])).toBe(handlers);
    expect(createContentIndexOffsetHandlers(undefined, textSeed(3))).toBeUndefined();
  });

  it('shifts ON_RUN_STEP index by the offset without mutating the original payload', () => {
    const { calls, handler } = makeRecorder();
    const wrapped = createContentIndexOffsetHandlers({ on_run_step: handler }, textSeed(3))!;
    const runStep = { id: 'step_1', index: 0, stepDetails: { type: 'message_creation' } };
    wrapped.on_run_step.handle('on_run_step', runStep as never);
    expect((calls[0].data as { index: number }).index).toBe(3);
    expect(runStep.index).toBe(0); // caller's object untouched
  });

  it('shifts ON_AGENT_UPDATE nested index', () => {
    const { calls, handler } = makeRecorder();
    const wrapped = createContentIndexOffsetHandlers({ on_agent_update: handler }, textSeed(2))!;
    wrapped.on_agent_update.handle('on_agent_update', {
      agent_update: { index: 1, runId: 'r' },
    } as never);
    expect((calls[0].data as { agent_update: { index: number } }).agent_update.index).toBe(3);
  });

  it('passes every other event handler through by reference (stateful instances intact)', () => {
    const { handler } = makeRecorder();
    const deltaHandler = { handle: jest.fn() };
    const wrapped = createContentIndexOffsetHandlers(
      { on_run_step: handler, on_message_delta: deltaHandler },
      textSeed(5),
    )!;
    expect(wrapped.on_message_delta).toBe(deltaHandler);
    // Deltas carry no index — they resolve through the (shifted) stepMap entry.
    wrapped.on_message_delta.handle('on_message_delta', { id: 'step_1', delta: {} } as never);
    expect(deltaHandler.handle).toHaveBeenCalledTimes(1);
  });

  it('rebinds a resumed tool step to its seeded unresolved slot by tool_call id', () => {
    const { calls, handler } = makeRecorder();
    const seed = [
      { type: 'text' },
      { type: 'tool_call', tool_call: { id: 'tc_paused', output: '' } },
      { type: 'tool_call', tool_call: { id: 'tc_done', output: 'already resolved' } },
    ];
    const wrapped = createContentIndexOffsetHandlers({ on_run_step: handler }, seed)!;

    // The paused call's re-execution must land on its seeded slot (1), not 0+3.
    wrapped.on_run_step.handle('on_run_step', {
      id: 'step_t',
      index: 0,
      stepDetails: { type: 'tool_calls', tool_calls: [{ id: 'tc_paused' }] },
    } as never);
    expect((calls[0].data as { index: number }).index).toBe(1);

    // Resolved seeded calls rebind too: ids are minted per call, so a same-id
    // step can only be the interrupted batch re-executing (e.g. an ask part
    // whose answer the resume controller pre-stamped onto the seed).
    wrapped.on_run_step.handle('on_run_step', {
      id: 'step_u',
      index: 1,
      stepDetails: { type: 'tool_calls', tool_calls: [{ id: 'tc_done' }] },
    } as never);
    expect((calls[1].data as { index: number }).index).toBe(2);

    // Message steps always offset.
    wrapped.on_run_step.handle('on_run_step', {
      id: 'step_m',
      index: 2,
      stepDetails: { type: 'message_creation' },
    } as never);
    expect((calls[2].data as { index: number }).index).toBe(5);
  });

  it('leaves a runStep without a numeric index unshifted (defensive)', () => {
    const { calls, handler } = makeRecorder();
    const wrapped = createContentIndexOffsetHandlers({ on_run_step: handler }, textSeed(4))!;
    const weird = { id: 'step_x' };
    wrapped.on_run_step.handle('on_run_step', weird as never);
    expect(calls[0].data).toBe(weird);
  });
});

describe('hydrateResumeRunSteps', () => {
  it('restores step and tool-call identity so a resumed completion updates its seeded card', () => {
    const { contentParts, aggregateContent, stepMap } = createContentAggregator();
    contentParts.push(
      { type: ContentTypes.TEXT, text: 'Before approval' },
      {
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          id: 'call-approval',
          name: 'approval_probe',
          args: '{"value":"before"}',
        },
      },
    );
    const runStep: RunStep = {
      id: 'step-approval',
      runId: 'response-1',
      type: StepTypes.TOOL_CALLS,
      index: 1,
      stepDetails: {
        type: StepTypes.TOOL_CALLS,
        tool_calls: [
          {
            id: 'call-approval',
            name: 'approval_probe',
            args: { value: 'before' },
          },
        ],
      },
      usage: null,
    };
    const toolCallStepIds = new Map<string, string>();

    hydrateResumeRunSteps([runStep], stepMap, { toolCallStepIds }, contentParts);
    aggregateContent({
      event: GraphEvents.ON_RUN_STEP_COMPLETED,
      data: {
        result: {
          id: 'step-approval',
          index: 1,
          type: ContentTypes.TOOL_CALL,
          tool_call: {
            id: 'call-approval',
            name: 'approval_probe',
            args: { value: 'before' },
            output: 'approved output',
          },
        },
      },
    });

    expect(stepMap.get('step-approval')).toBe(runStep);
    expect(toolCallStepIds.get('call-approval')).toBe('step-approval');
    expect(contentParts[1]).toMatchObject({
      type: ContentTypes.TOOL_CALL,
      tool_call: {
        id: 'call-approval',
        output: 'approved output',
        progress: 1,
      },
    });
  });

  it('realigns a stale persisted index to the seeded tool card by tool-call id', () => {
    const { contentParts, aggregateContent, stepMap } = createContentAggregator();
    contentParts.push(
      { type: ContentTypes.TEXT, text: 'Prepended after the step was recorded' },
      {
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          id: 'call-shifted',
          name: 'approval_probe',
          args: '{"value":"shifted"}',
        },
      },
    );
    const staleRunStep: RunStep = {
      id: 'step-shifted',
      runId: 'response-1',
      type: StepTypes.TOOL_CALLS,
      index: 0,
      stepDetails: {
        type: StepTypes.TOOL_CALLS,
        tool_calls: [
          {
            id: 'call-shifted',
            name: 'approval_probe',
            args: { value: 'shifted' },
          },
        ],
      },
      usage: null,
    };
    const toolCallStepIds = new Map<string, string>();

    hydrateResumeRunSteps([staleRunStep], stepMap, { toolCallStepIds }, contentParts);
    aggregateContent({
      event: GraphEvents.ON_RUN_STEP_COMPLETED,
      data: {
        result: {
          id: 'step-shifted',
          index: 0,
          type: ContentTypes.TOOL_CALL,
          tool_call: {
            id: 'call-shifted',
            name: 'approval_probe',
            args: { value: 'shifted' },
            output: 'shifted output',
          },
        },
      },
    });

    expect(staleRunStep.index).toBe(0);
    expect(stepMap.get('step-shifted')?.index).toBe(1);
    expect(contentParts[0]).toEqual({
      type: ContentTypes.TEXT,
      text: 'Prepended after the step was recorded',
    });
    expect(contentParts[1]).toMatchObject({
      type: ContentTypes.TOOL_CALL,
      tool_call: {
        id: 'call-shifted',
        output: 'shifted output',
        progress: 1,
      },
    });
  });
});

describe('attachAskUserQuestionAnswer', () => {
  const question = { question: 'Which env?', options: [{ label: 'Staging', value: 'staging' }] };
  const askPart = (output?: string) => ({
    type: 'tool_call',
    tool_call: {
      id: 'tc1',
      name: 'ask_user_question',
      args: '',
      ...(output != null && { output }),
    },
  });

  it('stamps args (the authoritative question) and output (the answer) onto the last unanswered ask part', () => {
    const content = [{ type: 'text' } as never, askPart()];
    const next = attachAskUserQuestionAnswer(content as never, question as never, 'staging');
    expect(next).not.toBe(content);
    const patched = (next[1] as { tool_call: Record<string, unknown> }).tool_call;
    expect(patched.output).toBe('staging');
    expect(patched.progress).toBe(1);
    expect(JSON.parse(patched.args as string)).toEqual(question);
    // original untouched (pure)
    expect((content[1] as { tool_call: { output?: string } }).tool_call.output).toBeUndefined();
  });

  it('skips already-answered ask parts and targets the newest unanswered one', () => {
    const content = [askPart('earlier answer'), askPart()];
    const next = attachAskUserQuestionAnswer(content as never, question as never, 'blue');
    expect((next[0] as { tool_call: { output: string } }).tool_call.output).toBe('earlier answer');
    expect((next[1] as { tool_call: { output: string } }).tool_call.output).toBe('blue');
  });

  it('returns the input array untouched when no ask part matches', () => {
    const content = [{ type: 'text' } as never, askPart('done')];
    expect(attachAskUserQuestionAnswer(content as never, question as never, 'x')).toBe(content);
  });

  it('targets the payload tool_call_id exactly when provided (multi-ask turn)', () => {
    const first = {
      type: 'tool_call',
      tool_call: { id: 'tc_a', name: 'ask_user_question', args: '' },
    };
    const second = {
      type: 'tool_call',
      tool_call: { id: 'tc_b', name: 'ask_user_question', args: '' },
    };
    const next = attachAskUserQuestionAnswer(
      [first, second] as never,
      question as never,
      'the answer',
      'tc_a',
    );
    expect((next[0] as { tool_call: { output?: string } }).tool_call.output).toBe('the answer');
    expect((next[1] as { tool_call: { output?: string } }).tool_call.output).toBeUndefined();
  });

  it('returns the input untouched when the payload tool_call_id matches no part', () => {
    const content = [askPart()];
    expect(
      attachAskUserQuestionAnswer(content as never, question as never, 'x', 'tc_missing'),
    ).toBe(content);
  });

  it('stamps batched args and structured answers onto one ask tool call', () => {
    const request = {
      questions: [
        { id: 'environment', question: 'Which env?' },
        { id: 'window', question: 'Which window?' },
      ],
    };
    const output = JSON.stringify({ answers: { environment: 'staging', window: '7d' } });
    const next = attachAskUserQuestionAnswer([askPart()] as never, request, output);
    const toolCall = (next[0] as { tool_call: { args: string; output: string } }).tool_call;
    expect(JSON.parse(toolCall.args)).toEqual(request);
    expect(JSON.parse(toolCall.output)).toEqual({
      answers: { environment: 'staging', window: '7d' },
    });
  });
});

describe('durable ask-user answers', () => {
  it('builds a typed stamp from the validated pending action', () => {
    const pendingAction = {
      actionId: 'action-2',
      streamId: 'stream-1',
      createdAt: 1,
      payload: {
        type: 'ask_user_question',
        question: { question: 'Which env?' },
        tool_call_id: 'ask-2',
      },
    } satisfies Agents.PendingAction;

    expect(buildResolvedAskUserQuestion(pendingAction, { answer: 'production' })).toEqual({
      request: { question: 'Which env?' },
      output: 'production',
      toolCallId: 'ask-2',
    });
  });

  it('associates an ID-less answer with its pause-time content slot', () => {
    const pendingAction = {
      actionId: 'action-legacy',
      streamId: 'stream-1',
      createdAt: 1,
      payload: {
        type: 'ask_user_question',
        question: { question: 'Newest?' },
      },
    } satisfies Agents.PendingAction;

    expect(buildResolvedAskUserQuestion(pendingAction, { answer: 'yes' }, 2)).toEqual({
      request: { question: 'Newest?' },
      output: 'yes',
      contentIndex: 2,
    });
  });

  it('marks an ID-less answer whose paused content part was missing', () => {
    const pendingAction = {
      actionId: 'action-missing',
      streamId: 'stream-1',
      createdAt: 1,
      payload: {
        type: 'ask_user_question',
        question: { question: 'Missing?' },
      },
    } satisfies Agents.PendingAction;

    expect(buildResolvedAskUserQuestion(pendingAction, { answer: 'yes' }, undefined, true)).toEqual(
      {
        request: { question: 'Missing?' },
        output: 'yes',
        contentMissing: true,
      },
    );
  });

  it('accumulates exact-ID answers and replaces a repeated tool call', () => {
    const first = { request: 'First?', output: 'one', toolCallId: 'ask-1' };
    const second = { request: 'Second?', output: 'two', toolCallId: 'ask-2' };
    const corrected = { request: 'First?', output: 'corrected', toolCallId: 'ask-1' };

    expect(appendResolvedAskUserQuestion([first, second], corrected)).toEqual([second, corrected]);
  });

  it('reconstructs multiple retained answers in one content pass', () => {
    const content: Array<{
      type: string;
      tool_call: { id: string; name: string; args: string; output?: string };
    }> = [
      { type: 'tool_call', tool_call: { id: 'ask-1', name: 'ask_user_question', args: '' } },
      { type: 'tool_call', tool_call: { id: 'ask-2', name: 'ask_user_question', args: '' } },
    ];
    const next = attachAskUserQuestionAnswers(content, [
      { request: 'First?', output: 'one', toolCallId: 'ask-1' },
      { request: 'Second?', output: 'two', toolCallId: 'ask-2' },
    ]);

    expect(next.map((part) => part.tool_call.output)).toEqual(['one', 'two']);
    expect(next.map((part) => JSON.parse(part.tool_call.args))).toEqual(['First?', 'Second?']);
  });

  it('answers a question that a subagent put, by its id alone', () => {
    const ask = (id: string) => ({
      type: 'tool_call',
      tool_call: { id, name: 'ask_user_question', args: '' },
    });
    const outer = {
      type: 'tool_call',
      tool_call: { id: 'sub-1', name: 'subagent', subagent_content: [ask('ask-1'), ask('ask-2')] },
    };
    const inner = {
      type: 'tool_call',
      tool_call: { id: 'sub-0', name: 'subagent', subagent_content: [outer] },
    };
    const content = [inner];
    const [part] = attachAskUserQuestionAnswers(content, [
      { request: 'Day?', output: 'Monday', toolCallId: 'ask-2' },
    ]);
    const [below] = part.tool_call.subagent_content;
    expect(below.tool_call.subagent_content).toEqual([
      ask('ask-1'),
      expect.objectContaining({
        tool_call: expect.objectContaining({ id: 'ask-2', args: '"Day?"', output: 'Monday' }),
      }),
    ]);
    expect(attachAskUserQuestionAnswers(content, [{ request: 'Day?', output: 'Monday' }])).toBe(
      content,
    );
  });

  it('restores a legacy answer after an indexed answer in the same turn', () => {
    const content = ['ask-1', 'ask-2'].map((id) => ({
      type: 'tool_call',
      tool_call: { id, name: 'ask_user_question', args: '' },
    }));

    expect(
      attachAskUserQuestionAnswers(content, [
        { request: 'First?', output: 'one', contentIndex: 0 },
        { request: 'Second?', output: 'two' },
      ]),
    ).toMatchObject([{ tool_call: { output: 'one' } }, { tool_call: { output: 'two' } }]);
  });

  it('keeps a legacy answer on the earlier ask when a later ask is unanswered', () => {
    const content: Array<{
      type: string;
      tool_call: { id: string; name: string; args: string; output?: string };
    }> = [
      { type: 'tool_call', tool_call: { id: 'ask-1', name: 'ask_user_question', args: '' } },
      { type: 'tool_call', tool_call: { id: 'ask-2', name: 'ask_user_question', args: '' } },
    ];

    const next = attachAskUserQuestionAnswers(content, [{ request: 'First?', output: 'one' }]);

    expect(next[0].tool_call.output).toBe('one');
    expect(next[1].tool_call.output).toBeUndefined();
  });

  it('targets the pause-time slot when an ID-less action has multiple empty asks', () => {
    const request = { question: 'Newest?' };
    const content: Array<{
      type: string;
      tool_call: { id: string; name: string; args: string; output?: string };
    }> = [
      { type: 'tool_call', tool_call: { id: 'ask-1', name: 'ask_user_question', args: '' } },
      { type: 'tool_call', tool_call: { id: 'ask-2', name: 'ask_user_question', args: '' } },
    ];
    const contentIndex = findAskUserQuestionContentIndex(content, undefined, request);

    const next = attachAskUserQuestionAnswers(content, [{ request, output: 'yes', contentIndex }]);

    expect(contentIndex).toBe(1);
    expect(next[0].tool_call.output).toBeUndefined();
    expect(next[1].tool_call.output).toBe('yes');
  });

  it('consumes a legacy stamp already present on content before a later ask', () => {
    const firstRequest = { question: 'First?' };
    const content = [
      {
        type: 'tool_call',
        tool_call: {
          id: 'ask-1',
          name: 'ask_user_question',
          args: JSON.stringify(firstRequest),
          output: 'one',
        },
      },
      { type: 'tool_call', tool_call: { id: 'ask-2', name: 'ask_user_question', args: '' } },
    ];

    const next = attachAskUserQuestionAnswers(content, [{ request: firstRequest, output: 'one' }]);

    expect(next).toBe(content);
    expect(next[1].tool_call.output).toBeUndefined();
  });

  it('does not slide ambiguous legacy metadata past different answered content', () => {
    const content = [
      {
        type: 'tool_call',
        tool_call: {
          id: 'ask-1',
          name: 'ask_user_question',
          args: JSON.stringify({ question: 'Different?' }),
          output: 'different',
        },
      },
      { type: 'tool_call', tool_call: { id: 'ask-2', name: 'ask_user_question', args: '' } },
    ];

    const next = attachAskUserQuestionAnswers(content, [
      { request: { question: 'First?' }, output: 'one' },
    ]);

    expect(next).toBe(content);
    expect(next[1].tool_call.output).toBeUndefined();
  });

  it('does not bind a missing-content answer to a later ask', () => {
    const content: Array<{
      type: string;
      tool_call: { id: string; name: string; args: string; output?: string };
    }> = [
      { type: 'tool_call', tool_call: { id: 'later-ask', name: 'ask_user_question', args: '' } },
    ];

    const next = attachAskUserQuestionAnswers(content, [
      { request: { question: 'Missing?' }, output: 'old answer', contentMissing: true },
    ]);

    expect(next).toBe(content);
    expect(next[0].tool_call.output).toBeUndefined();
  });
});

describe('attachAskUserQuestionArgs (pause-time stamp)', () => {
  const question = { question: 'Which env?' };
  it('keeps the unanswered question in the saved subagent transcript by call id', () => {
    const ask = {
      type: 'tool_call',
      tool_call: { id: 'child', name: 'ask_user_question', args: '' },
    };
    const parent = { type: 'tool_call', tool_call: { name: 'subagent', subagent_content: [ask] } };
    const next = attachAskUserQuestionArgs([parent], question, 'child');
    expect(next[0].tool_call.subagent_content[0].tool_call.args).toBe(JSON.stringify(question));
    expect(ask.tool_call.args).toBe('');
    expect(attachAskUserQuestionArgs([parent], question)[0]).toBe(parent);
  });

  it('stamps args on the newest empty ask part, pure', () => {
    const content = [
      { type: 'tool_call', tool_call: { id: 'tc1', name: 'ask_user_question', args: '' } },
    ];
    const next = attachAskUserQuestionArgs(content as never, question as never);
    expect(next).not.toBe(content);
    expect(JSON.parse((next[0] as { tool_call: { args: string } }).tool_call.args)).toEqual(
      question,
    );
    expect((content[0] as { tool_call: { args: string } }).tool_call.args).toBe('');
  });
  it('skips parts that already have args or an output', () => {
    const withArgs = [
      { type: 'tool_call', tool_call: { name: 'ask_user_question', args: '{"question":"x"}' } },
    ];
    expect(attachAskUserQuestionArgs(withArgs as never, question as never)).toBe(withArgs);
    const answered = [
      { type: 'tool_call', tool_call: { name: 'ask_user_question', args: '', output: 'done' } },
    ];
    expect(attachAskUserQuestionArgs(answered as never, question as never)).toBe(answered);
  });

  it('targets the payload tool_call_id exactly when provided (multi-ask turn)', () => {
    const content = [
      { type: 'tool_call', tool_call: { id: 'tc_a', name: 'ask_user_question', args: '' } },
      { type: 'tool_call', tool_call: { id: 'tc_b', name: 'ask_user_question', args: '' } },
    ];
    const next = attachAskUserQuestionArgs(content as never, question as never, 'tc_a');
    expect(JSON.parse((next[0] as { tool_call: { args: string } }).tool_call.args)).toEqual(
      question,
    );
    expect((next[1] as { tool_call: { args: string } }).tool_call.args).toBe('');
  });

  it('stamps the complete batched request at pause time', () => {
    const content = [
      { type: 'tool_call', tool_call: { id: 'tc1', name: 'ask_user_question', args: '' } },
    ];
    const request = {
      questions: [
        { id: 'environment', question: 'Which env?' },
        { id: 'window', question: 'Which window?' },
      ],
    };
    const next = attachAskUserQuestionArgs(content as never, request);
    expect(JSON.parse((next[0] as { tool_call: { args: string } }).tool_call.args)).toEqual(
      request,
    );
  });
});

describe('durable tool approvals', () => {
  const action = (actionId: string, ids: string[]): Agents.PendingAction => ({
    actionId,
    streamId: 'stream-1',
    createdAt: 1,
    payload: buildToolApprovalPayload(
      ids.map((id) => ({ name: 'search', arguments: '{}', tool_call_id: id })),
    ),
  });
  const choices = ['approve', 'reject', 'edit'];

  it('adds each batch to the records and keeps the reason of a rejection', () => {
    const first = appendResolvedToolApprovals(undefined, action('a-1', ['call-1']), [
      { tool_call_id: 'call-1', decision: 'approve' },
    ]);
    const both = appendResolvedToolApprovals(first, action('a-2', ['call-2', 'call-3']), [
      { tool_call_id: 'call-2', decision: 'reject', reason: 'no' },
    ]);

    expect(both).toEqual([
      {
        toolCallId: 'call-1',
        approval: { actionId: 'a-1', allowed_decisions: choices, decision: 'approve' },
      },
      {
        toolCallId: 'call-2',
        approval: { actionId: 'a-2', allowed_decisions: choices, decision: 'reject', reason: 'no' },
      },
    ]);
    expect(parseResolvedToolApprovals(JSON.stringify(both))).toStrictEqual(both);
  });

  it('keeps the tool access of a yes on the job and out of the message', () => {
    const pause = action('a-1', ['call-1']);
    const resolutions = [
      { tool_call_id: 'call-1', decision: 'approve' as const, access: 'none' as const },
    ];
    const records = appendResolvedToolApprovals(undefined, pause, resolutions);
    expect(records).toMatchObject([{ toolCallId: 'call-1', access: 'none' }]);
    expect(parseResolvedToolApprovals(JSON.stringify(records))).toMatchObject([{ access: 'none' }]);
    const content = [{ type: 'tool_call', tool_call: { id: 'call-1', name: 'search' } }];
    expect(attachToolApprovals(content, records ?? [])).toEqual([
      {
        type: 'tool_call',
        tool_call: { ...content[0].tool_call, approval: records?.[0].approval },
      },
    ]);
    expect(records?.[0].approval).not.toHaveProperty('access');
  });

  it('has no records without a decision, and drops a malformed value', () => {
    expect(appendResolvedToolApprovals(undefined, undefined, undefined)).toBeUndefined();
    expect(parseResolvedToolApprovals(undefined)).toBeUndefined();
    expect(parseResolvedToolApprovals('{')).toBeUndefined();
    expect(parseResolvedToolApprovals('{}')).toBeUndefined();
    expect(parseResolvedToolApprovals('[null]')).toBeUndefined();
    expect(parseResolvedToolApprovals('[{"toolCallId":"call-1"}]')).toBeUndefined();
  });

  it('restores a missing record, also on a nested call, and changes nothing else', () => {
    const approval = { actionId: 'a-1', allowed_decisions: [], decision: 'approve' as const };
    const own = { ...approval, actionId: 'a-0' };
    const call = (id: string) => ({ id, name: 'search' });
    const content = [
      { type: 'text' },
      { type: 'tool_call', tool_call: call('call-1') },
      { type: 'tool_call', tool_call: { ...call('call-2'), approval: own } },
      {
        type: 'tool_call',
        tool_call: {
          ...call('task'),
          subagent_content: [{ type: 'tool_call', tool_call: call('call-3') }],
        },
      },
    ];
    const before = structuredClone(content);
    const records = ['call-1', 'call-2', 'call-3'].map((toolCallId) => ({ toolCallId, approval }));

    expect(attachToolApprovals(content, records)).toEqual([
      { type: 'text' },
      { type: 'tool_call', tool_call: { ...call('call-1'), approval } },
      { type: 'tool_call', tool_call: { ...call('call-2'), approval: own } },
      {
        type: 'tool_call',
        tool_call: {
          ...call('task'),
          subagent_content: [{ type: 'tool_call', tool_call: { ...call('call-3'), approval } }],
        },
      },
    ]);
    expect(content).toEqual(before);
    expect(attachResolvedDecisions(content, {})).toBe(content);
    expect(attachToolApprovals(content, [{ toolCallId: 'other', approval }])).toBe(content);
  });
});

describe('endWithoutFile', () => {
  const turn = (): TMessageContentParts[] => [
    {
      type: PartTypes.TOOL_CALL,
      tool_call: { id: 'ran', name: 'search', args: '{}', output: 'found' },
    },
    {
      type: PartTypes.TOOL_CALL,
      tool_call: { id: 'waited', name: 'send', args: '{}', awaitingApproval: true },
    },
  ];

  it('says that a file is gone, and that only the call that waited did not run', () => {
    const content = turn();
    expect(endWithoutFile(new AttachmentObjectNotFoundError('file-1'), content)).toBe(true);
    expect(content).toEqual([
      turn()[0],
      {
        type: 'tool_call',
        tool_call: {
          id: 'waited',
          name: 'send',
          args: '{}',
          progress: 1,
          output: expect.stringMatching(/^Blocked: /),
        },
      },
      { type: 'error', error: '{"type":"file_unavailable"}' },
    ]);
  });

  it('leaves the turn to others for any other error', () => {
    const content = turn();
    expect(endWithoutFile(new Error('down'), content)).toBe(false);
    expect(content).toEqual(turn());
  });
});
