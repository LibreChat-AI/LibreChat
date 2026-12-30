/**
 * @jest-environment jsdom
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { useAtomValue, useSetAtom, Provider as JotaiProvider } from 'jotai';
import {
  SCHEDULE_APPROVAL_REASON,
  HOOK_FAILURE_APPROVAL_REASON,
  SUBSCRIPTION_APPROVAL_REASON,
} from 'librechat-data-provider';
import type { PtcTraceEntry } from '../../../core/ptc';
import { MessagePartsHostProvider, emptyToolCallChrome } from '../../../react/host';
import { ptcTraceByToolCallId, ptcTraceKey } from '../../../react/stream/ptc';
import { MessageContext, useMessageContext } from '../../../react/message';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { initEnglish } from '../../../__fixtures__/i18n';
import PtcToolTrace from '../PtcToolTrace';

beforeAll(initEnglish);

/** The app's host for this card: the trace is live state, scoped to the message the card is in. */
const host = createMessagePartsHost({
  useMessage: () => useMessageContext(),
  usePtcTrace: (messageId, toolCallId) =>
    useAtomValue(
      ptcTraceByToolCallId(toolCallId && messageId ? ptcTraceKey(messageId, toolCallId) : ''),
    ),
  useToolCallChrome: () => ({ ...emptyToolCallChrome(), mcpServerNames: ['github'] }),
});

const TOOL_CALL_ID = 'call_ptc_1';
const MESSAGE_ID = 'response-msg-1';

function renderTrace(entries: PtcTraceEntry[], messageId = MESSAGE_ID, dropped = 0) {
  const Seed = () => {
    const set = useSetAtom(ptcTraceByToolCallId(ptcTraceKey(MESSAGE_ID, TOOL_CALL_ID)));
    React.useEffect(() => {
      if (entries.length > 0) {
        set({ entries, dropped });
      }
    }, [set]);
    return null;
  };

  return render(
    <MessagePartsHostProvider host={host}>
      <JotaiProvider>
        <Seed />
        <MessageContext.Provider value={{ messageId, isExpanded: false }}>
          <PtcToolTrace toolCallId={TOOL_CALL_ID} />
        </MessageContext.Provider>
      </JotaiProvider>
    </MessagePartsHostProvider>,
  );
}

describe('PtcToolTrace', () => {
  it('renders nothing when the call made no inner tool calls', () => {
    const { container } = renderTrace([]);
    expect(container).toBeEmptyDOMElement();
  });

  it('lists each inner call with its arguments', () => {
    renderTrace([
      { callId: 'a', name: 'read_file', status: 'success', args: 'path=a.ts', durationMs: 1200 },
      { callId: 'b', name: 'write_file', status: 'running', args: 'path=b.ts' },
    ]);

    expect(screen.getByText('Tool calls')).toBeInTheDocument();
    expect(screen.getByText('path=a.ts')).toBeInTheDocument();
    expect(screen.getByText('path=b.ts')).toBeInTheDocument();
    expect(screen.getByRole('list')).toHaveTextContent('running');
  });

  it('splits an MCP tool id into its server and tool name', () => {
    renderTrace([{ callId: 'a', name: 'search_code_mcp_github', status: 'running' }]);

    expect(screen.getByText('github')).toBeInTheDocument();
    expect(screen.getByText('search_code')).toBeInTheDocument();
  });

  it('shows a settled duration', () => {
    renderTrace([{ callId: 'a', name: 'read_file', status: 'success', durationMs: 1200 }]);

    expect(screen.getByText('1.2s')).toBeInTheDocument();
  });

  it('prints the failure message under the call that produced it', () => {
    renderTrace([
      { callId: 'a', name: 'write_file', status: 'error', args: 'path=/etc/x', error: 'Denied' },
    ]);

    expect(screen.getByText('path=/etc/x')).toBeInTheDocument();
    expect(screen.getByText('Denied')).toBeInTheDocument();
  });

  it('falls back to a generic failure label when no message came through', () => {
    renderTrace([{ callId: 'a', name: 'write_file', status: 'error' }]);

    expect(screen.getAllByText('failed').length).toBeGreaterThan(0);
  });

  it.each([
    [HOOK_FAILURE_APPROVAL_REASON, /^Not run: Approval policy hook failed/],
    [SCHEDULE_APPROVAL_REASON, /^Not run: You asked to approve each use/],
    [SUBSCRIPTION_APPROVAL_REASON, /^Not run: You asked to approve each use/],
  ])('explains the coded reason %s in words', (code, words) => {
    renderTrace([{ callId: 'a', name: 'write_file', status: 'error', refused: true, error: code }]);

    expect(screen.getByText(words)).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(code))).not.toBeInTheDocument();
  });

  it('says that a refused call did not run, with the reason where it may be shown', () => {
    renderTrace([
      { callId: 'a', name: 'write_file', status: 'error', refused: true, error: 'Not allowed' },
      { callId: 'b', name: 'read_file', status: 'error', refused: true },
    ]);

    expect(screen.getByText('Not run: Not allowed')).toBeInTheDocument();
    expect(screen.getAllByText('not run').length).toBeGreaterThan(1);
    expect(screen.queryByText('failed')).not.toBeInTheDocument();
  });

  it('speaks a completion status even when the call was too fast to time', () => {
    renderTrace([{ callId: 'a', name: 'read_file', status: 'success' }]);

    expect(screen.getByText('done')).toBeInTheDocument();
  });

  it('speaks an interrupted outcome for a call a stream gap cut off', () => {
    renderTrace([{ callId: 'c1', name: 'write_file', status: 'interrupted' }]);
    expect(screen.getByText('interrupted')).toBeInTheDocument();
    /** Neither a failure nor still in flight: no error styling, no spinner. */
    expect(screen.queryByText('failed')).not.toBeInTheDocument();
    expect(screen.queryByText('running')).not.toBeInTheDocument();
  });

  it('says how many calls the cap dropped rather than truncating silently', () => {
    renderTrace([{ callId: 'a', name: 'read_file', status: 'success' }], MESSAGE_ID, 42);

    expect(screen.getByText('+42 earlier calls')).toBeInTheDocument();
  });

  it('shows no truncation notice when nothing was dropped', () => {
    renderTrace([{ callId: 'a', name: 'read_file', status: 'success' }]);

    expect(screen.queryByText(/earlier calls/)).not.toBeInTheDocument();
  });

  it('does not show another message\u2019s trace in this card', () => {
    renderTrace([{ callId: 'a', name: 'read_file', status: 'success' }], 'a-different-message');

    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });
});
