import React from 'react';
import { RecoilRoot } from 'recoil';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  activeGenerationCreatedAtByConvoId,
  pendingApprovalActionFamily,
} from '@librechat/chat/react';
import type { Agents } from 'librechat-data-provider';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import ApprovalProvider from '~/components/Chat/Messages/Content/ApprovalContext';
import { ChatContext } from '~/Providers/ChatContext';
import { PendingToolApprovalPanel } from '../Review';

const mockApprovalMutate = jest.fn();

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  /** The approval card in each row is the chat package's, which localizes through this module. */
  useLocalize: () => jest.requireMock<{ useLocalize: () => unknown }>('~/hooks').useLocalize(),
  Button: jest
    .requireActual('react')
    .forwardRef(
      (
        { children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>,
        ref: React.Ref<HTMLButtonElement>,
      ) => (
        <button ref={ref} {...props}>
          {children}
        </button>
      ),
    ),
  TextareaAutosize: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => (
    <textarea {...props} />
  ),
  TooltipAnchor: ({ render }: { render: React.ReactNode }) => render,
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string | number, string | number>) => {
    const labels: Record<string, string> = {
      com_ui_review_action: 'Review 1 action',
      com_ui_review_actions: `Review ${values?.[0]} actions`,
      com_ui_review_create_file: `Create ${values?.[0]}`,
      com_ui_review_run_command: 'Run command',
      com_ui_proposed_contents: 'Proposed contents',
      com_ui_proposed_command: 'Proposed command',
      com_ui_acquire_proxy: 'Acquire proxy',
      com_ui_acquisition_not_started: 'No resource has been acquired yet.',
      com_ui_persona_id: 'Persona ID',
      com_ui_provider: 'Provider',
      com_ui_product: 'Product',
      com_ui_location: 'Location',
      com_ui_zip_code: 'ZIP code',
      com_ui_asn: 'ASN',
      com_ui_protocol: 'Protocol',
      com_ui_lifetime_seconds: 'Lifetime (seconds)',
      com_ui_bandwidth_limit_gb: 'Bandwidth limit (GB)',
      com_ui_idempotency_key: 'Idempotency key',
      com_ui_view_raw_arguments: 'View raw arguments',
      com_ui_decisions_selected: `${values?.[0]} of ${values?.[1]} decisions selected`,
      com_ui_approve: 'Approve',
      com_ui_reject: 'Reject',
      com_ui_continue: 'Continue',
      com_ui_collapse: 'Collapse',
    };
    return labels[key] ?? key;
  },
}));

jest.mock('~/data-provider', () => ({
  useSubmitToolApprovalMutation: () => ({ mutate: mockApprovalMutate }),
  useSubmitAskAnswerMutation: () => ({ mutate: jest.fn() }),
}));

jest.mock('~/store/agents', () => ({
  useGetEphemeralAgent: () => () => undefined,
}));

const getEphemeralAgent = jest.fn(() => ({ mcp: ['server'] }));

const chatContextValue = {
  conversation: {
    conversationId: 'conversation-1',
    endpoint: 'agents',
    agent_id: 'agent-1',
    model: 'model-1',
  },
  getMessages: () => [],
  setMessages: jest.fn(),
} as unknown as React.ContextType<typeof ChatContext>;

const pendingAction: Agents.PendingAction = {
  actionId: 'action-1',
  streamId: 'stream-1',
  conversationId: 'conversation-1',
  createdAt: 1000,
  payload: {
    type: 'tool_approval',
    action_requests: [
      {
        name: 'create_file',
        source: 'librechat_code',
        tool_call_id: 'call-1',
        arguments: { path: 'src/new.ts', content: 'export const value = 1;' },
      },
      {
        name: 'bash_tool',
        source: 'librechat_code',
        tool_call_id: 'call-2',
        arguments: { command: 'npm test -- new' },
      },
    ],
    review_configs: [
      {
        action_name: 'create_file',
        tool_call_id: 'call-1',
        allowed_decisions: ['approve', 'reject'],
      },
      {
        action_name: 'bash_tool',
        tool_call_id: 'call-2',
        allowed_decisions: ['approve', 'reject'],
      },
    ],
  },
};

const acquisitionAction: Agents.PendingAction = {
  actionId: 'action-acquire',
  streamId: 'stream-1',
  conversationId: 'conversation-1',
  createdAt: 1000,
  payload: {
    type: 'tool_approval',
    action_requests: [
      {
        name: 'acquire_proxy',
        source: 'librechat_code',
        tool_call_id: 'call-acquire',
        arguments: {
          personaId: 'persona-1',
          resourceProvider: 'byteful',
          idempotencyKey: 'intent-1',
          selection: {
            provider: 'byteful',
            kind: 'isp',
            country: 'US',
            target: { subdivision: 'new_york', city: 'new_york' },
          },
        },
      },
    ],
    review_configs: [
      {
        action_name: 'acquire_proxy',
        tool_call_id: 'call-acquire',
        allowed_decisions: ['approve', 'reject'],
      },
    ],
  },
};

describe('app composer review panel', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function renderPanel(action: Agents.PendingAction) {
    const jotaiStore = createStore();
    jotaiStore.set(pendingApprovalActionFamily('conversation-1'), action);
    jotaiStore.set(activeGenerationCreatedAtByConvoId('conversation-1'), 1000);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RecoilRoot>
          <JotaiProvider store={jotaiStore}>
            <ChatSettingsContext.Provider value={{ ...defaultChatSettings, getEphemeralAgent }}>
              <ChatContext.Provider value={chatContextValue}>
                <ApprovalProvider pendingAction={action}>
                  <PendingToolApprovalPanel conversationId="conversation-1" />
                </ApprovalProvider>
              </ChatContext.Provider>
            </ChatSettingsContext.Provider>
          </JotaiProvider>
        </RecoilRoot>
      </QueryClientProvider>,
    );
    return jotaiStore;
  }

  test('Continue sends the whole batch with the conversation fields through the app host', async () => {
    renderPanel(pendingAction);

    await screen.findByRole('region', { name: 'Review 2 actions' });
    const approvals = screen.getAllByRole('button', { name: 'Approve' });
    fireEvent.click(approvals[0]);
    fireEvent.click(approvals[1]);
    const submit = screen.getByRole('button', { name: 'Continue' });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    expect(mockApprovalMutate).toHaveBeenCalledTimes(1);
    expect(mockApprovalMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conversation-1',
        generationCreatedAt: 1000,
        endpoint: 'agents',
        agent_id: 'agent-1',
        model: 'model-1',
        ephemeralAgent: { mcp: ['server'] },
        actionId: 'action-1',
        decisions: [
          expect.objectContaining({ tool_call_id: 'call-1', decision: 'approve' }),
          expect.objectContaining({ tool_call_id: 'call-2', decision: 'approve' }),
        ],
      }),
      expect.any(Object),
    );
  });

  test('shows a structured acquisition summary with a raw-arguments disclosure', async () => {
    renderPanel(acquisitionAction);

    expect(await screen.findByText('Acquire proxy')).toBeInTheDocument();
    expect(screen.getByText('No resource has been acquired yet.')).toBeInTheDocument();
    expect(screen.getByText('Persona ID')).toBeInTheDocument();
    expect(screen.getByText('persona-1')).toBeInTheDocument();
    expect(screen.getByText('Byteful')).toBeInTheDocument();
    expect(screen.getByText('ISP')).toBeInTheDocument();
    expect(screen.getByText('New York, US')).toBeInTheDocument();
    expect(screen.getByText('intent-1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();

    const summary = screen.getByText('View raw arguments');
    const disclosure = summary.closest('details');
    expect(disclosure).not.toHaveAttribute('open');
    fireEvent.click(summary);
    expect(disclosure).toHaveAttribute('open');
    expect(screen.getByText(/"personaId": "persona-1"/)).toBeInTheDocument();
  });

  test('retains the raw preview for malformed acquisition arguments', async () => {
    const malformed: Agents.PendingAction = {
      ...acquisitionAction,
      payload: {
        type: 'tool_approval',
        action_requests: [
          {
            name: 'acquire_proxy',
            source: 'librechat_code',
            tool_call_id: 'call-acquire',
            arguments: '{"personaId":',
          },
        ],
        review_configs: [
          {
            action_name: 'acquire_proxy',
            tool_call_id: 'call-acquire',
            allowed_decisions: ['approve', 'reject'],
          },
        ],
      },
    };
    renderPanel(malformed);

    expect(await screen.findByText('{"personaId":')).toBeInTheDocument();
    expect(screen.queryByText('Acquire proxy')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
  });
});
