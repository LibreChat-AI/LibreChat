/**
 * @jest-environment jsdom
 */
import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { Provider as JotaiProvider, createStore } from 'jotai';
import type { Agents } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { ResumeSubmitTransport } from '../context';
import ApprovalProvider, { ResumeSubmitContext, useApprovalContext } from '../context';
import { heldActionsAtom } from '../../../react/seats';
import useDecision from '../useDecision';

let seq = 0;

function renderDecision(
  args: Record<string, unknown>,
  {
    said,
    runs = false,
    allowed = ['approve', 'reject', 'edit', 'respond'],
    available = true,
  }: {
    said?: string;
    runs?: boolean;
    allowed?: Agents.ToolApprovalDecisionType[];
    available?: boolean;
  } = {},
) {
  const actionId = `decision-action-${(seq += 1)}`;
  const toolCallId = 'call-0';
  const sent: Agents.ToolApprovalResolution[][] = [];
  const transport: ResumeSubmitTransport = {
    submitToolApproval: (_id, decisions) => {
      sent.push(decisions);
      return Promise.resolve();
    },
    submitAskAnswer: () => Promise.resolve(),
  };
  const pendingAction: Agents.PendingAction = {
    actionId,
    streamId: 'stream-1',
    conversationId: 'chat-1',
    createdAt: 1000,
    payload: {
      type: 'tool_approval',
      action_requests: [{ name: 'send_mail', tool_call_id: toolCallId, arguments: args }],
      review_configs: [
        { action_name: 'send_mail', tool_call_id: toolCallId, allowed_decisions: allowed },
      ],
    },
  };
  const store = createStore();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <JotaiProvider store={store}>
      <ResumeSubmitContext.Provider value={available ? transport : null}>
        <ApprovalProvider pendingAction={pendingAction}>{children}</ApprovalProvider>
      </ResumeSubmitContext.Provider>
    </JotaiProvider>
  );

  const hook = renderHook(
    () =>
      useDecision({
        approval: { actionId, allowed_decisions: allowed },
        toolCallId,
        args,
        said,
        runs,
        several: false,
      }),
    { wrapper },
  );
  act(() => void jest.advanceTimersByTime(600));
  return { ...hook, sent };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('useDecision', () => {
  it('sends a plain approval when arguments are unchanged even if intent is not the first key', async () => {
    const { result, sent } = renderDecision(
      { to: 'a@example.com', intent: 'Send a status update' },
      { said: 'Send a status update' },
    );

    act(() => result.current.open('edit'));
    expect(result.current.complete).toBe(true);
    await act(async () => {
      result.current.send();
    });

    expect(sent).toEqual([[{ tool_call_id: 'call-0', decision: 'approve' }]]);
  });

  it.each([
    [
      'reordered top-level keys',
      { first: 'x', second: 'y' },
      undefined,
      '{"second": "y", "first": "x"}',
    ],
    [
      'reordered nested object keys',
      { outer: { x: 1, y: 2 }, z: 3 },
      undefined,
      '{"outer": {"y": 2, "x": 1}, "z": 3}',
    ],
    [
      'numbers written differently',
      { n: 1, m: 100, zero: 0 },
      undefined,
      '{"n": 1.0, "m": 1e2, "zero": -0}',
    ],
    [
      'intent manually re-added at the end with the same value',
      { intent: 'Inspect config', a: 1, b: 2 },
      'Inspect config',
      '{"b": 2, "a": 1, "intent": "Inspect config"}',
    ],
    [
      'tool argument named intent kept unchanged when not first',
      { query: 'acme', intent: 'billing' },
      undefined,
      '{"intent": "billing", "query": "acme"}',
    ],
  ])(
    'sends a plain approval when edited arguments are semantically equal (%s)',
    async (_label, args, said, edited) => {
      const { result, sent } = renderDecision(args, { said });

      act(() => result.current.open('edit'));
      act(() => result.current.type(edited));
      await act(async () => {
        result.current.send();
      });

      expect(sent).toEqual([[{ tool_call_id: 'call-0', decision: 'approve' }]]);
    },
  );

  it('sends an edit when array order or an own intent argument actually changes', async () => {
    const first = renderDecision({ items: [1, 2] });
    act(() => first.result.current.open('edit'));
    act(() => first.result.current.type('{"items": [2, 1]}'));
    await act(async () => {
      first.result.current.send();
    });
    expect(first.sent).toEqual([
      [{ tool_call_id: 'call-0', decision: 'edit', editedArguments: { items: [2, 1] } }],
    ]);

    const second = renderDecision({ query: 'acme', intent: 'billing' });
    act(() => second.result.current.open('edit'));
    act(() => second.result.current.type('{"query": "acme", "intent": "support"}'));
    await act(async () => {
      second.result.current.send();
    });
    expect(second.sent).toEqual([
      [
        {
          tool_call_id: 'call-0',
          decision: 'edit',
          editedArguments: { query: 'acme', intent: 'support' },
        },
      ],
    ]);
  });

  it('keeps expired status and locks controls after returning from a chat switch when 409 landed while away', async () => {
    const actionId = `expired-away-${(seq += 1)}`;
    const toolCallId = 'call-0';
    let rejectRequest: ((error: unknown) => void) | undefined;
    const transport: ResumeSubmitTransport = {
      submitToolApproval: () =>
        new Promise<void>((_resolve, reject) => {
          rejectRequest = reject;
        }),
      submitAskAnswer: () => Promise.resolve(),
    };
    const pendingAction: Agents.PendingAction = {
      actionId,
      streamId: 'stream-1',
      conversationId: 'chat-1',
      createdAt: 1000,
      payload: {
        type: 'tool_approval',
        action_requests: [{ name: 'send_mail', tool_call_id: toolCallId, arguments: { a: 1 } }],
        review_configs: [
          {
            action_name: 'send_mail',
            tool_call_id: toolCallId,
            allowed_decisions: ['approve', 'reject'],
          },
        ],
      },
    };
    const store = createStore();
    store.set(heldActionsAtom, [actionId]);

    let activePending: Agents.PendingAction | null = pendingAction;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <JotaiProvider store={store}>
        <ResumeSubmitContext.Provider value={transport}>
          <ApprovalProvider pendingAction={activePending}>{children}</ApprovalProvider>
        </ResumeSubmitContext.Provider>
      </JotaiProvider>
    );

    const { result, rerender } = renderHook(
      () => ({
        decision: useDecision({
          approval: { actionId, allowed_decisions: ['approve', 'reject'] },
          toolCallId,
          args: { a: 1 },
          runs: false,
          several: false,
        }),
        status: useApprovalContext().getStatus(actionId),
      }),
      { wrapper },
    );
    act(() => void jest.advanceTimersByTime(600));

    act(() => result.current.decision.decide('approve'));
    expect(result.current.status).toBe('submitting');

    // Simulate switching away to another chat while the approval request is in flight.
    activePending = null;
    store.set(heldActionsAtom, []);
    rerender();

    // The server rejects with 409 while the user is on the other chat.
    await act(async () => {
      rejectRequest?.({ response: { status: 409 } });
      await Promise.resolve();
    });

    // Returning to the original chat must show the stop as expired and locked, never idle.
    activePending = pendingAction;
    store.set(heldActionsAtom, [actionId]);
    rerender();

    expect(result.current.status).toBe('expired');
    expect(result.current.decision.locked).toBe(true);
  });

  it.each(['{invalid', '[1, 2]', 'null', '"plain string"', '42'])(
    'refuses to send edited arguments when JSON is not a plain object (%s)',
    (bad) => {
      const { result, sent } = renderDecision({ to: 'a@example.com' });

      act(() => result.current.open('edit'));
      act(() => result.current.type(bad));
      expect(result.current.complete).toBe(false);
      act(() => result.current.send());

      expect(sent).toEqual([]);
    },
  );

  it('locks decisions when no resume transport is available', () => {
    const { result, sent } = renderDecision({ to: 'a@example.com' }, { available: false });

    expect(result.current.available).toBe(false);
    expect(result.current.locked).toBe(true);
    act(() => result.current.decide('approve'));

    expect(sent).toEqual([]);
  });
});
