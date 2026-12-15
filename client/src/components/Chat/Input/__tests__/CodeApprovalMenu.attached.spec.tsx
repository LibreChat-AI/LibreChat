import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import { useResumeOnLoad } from '@librechat/chat/react';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { activeGenerationCreatedAtByConvoId } from '@librechat/chat/react';
import { EModelEndpoint, LocalStorageKeys, dataService } from 'librechat-data-provider';
import type { CodeApprovalMode, TConversation, TMessage } from 'librechat-data-provider';
import type { StreamStatusResponse } from '@librechat/chat';
import type { ContextType } from 'react';
import ApprovalProvider, {
  useResumeSubmit,
  useApprovalContext,
} from '~/components/Chat/Messages/Content/ApprovalContext';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import { StreamHostTestProvider } from 'test/streamHost';
import { SteerHostTestProvider } from 'test/steerHost';
import { ChatContext } from '~/Providers/ChatContext';
import { ChatHostTestProvider } from 'test/chatHost';
import CodeApprovalMenu from '../CodeApprovalMenu';

const ID = 'conversation-1';
const STARTED_AT = 1000;

const mockApprove = jest.fn();
let mockStatus: StreamStatusResponse;

/** The save is an HTTP call; everything between the menu and it runs for real. */
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: { ...actual.dataService, setCodeApprovalMode: jest.fn() },
  };
});
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useCodeApprovalMode: jest.requireActual('~/hooks/Agents/useCodeApprovalMode').default,
}));
jest.mock('~/Providers', () => ({
  useFileMapContext: () => ({}),
  useAgentsMapContext: () => ({}),
}));
jest.mock('~/hooks/Agents/useAgentToolPermissions', () => () => ({
  agent: {
    id: 'agent-1',
    tools: ['execute_code'],
    stateful_code_sessions: true,
    code_environment_id: 'mac',
  },
}));
jest.mock('~/hooks/Agents/useGetAgentsConfig', () => () => ({
  agentsConfig: {
    statefulCodeSessions: {
      approvalsEnabled: true,
      approvalModes: ['ask', 'acceptEdits', 'fullAccess'],
      environments: [
        {
          id: 'mac',
          type: 'attached',
          configSchema: {
            permissions: {
              fileWrite: { allowed: ['ask', 'allow'], default: 'ask' },
              commandExecution: { allowed: ['ask', 'allow'], default: 'ask' },
            },
          },
        },
      ],
    },
  },
}));
jest.mock('~/data-provider', () => ({
  useCodeApprovalModeMutation: jest.requireActual('~/data-provider/CodeApproval/queries')
    .useCodeApprovalModeMutation,
  useSubmitToolApprovalMutation: () => ({ mutate: mockApprove }),
  useSubmitAskAnswerMutation: () => ({ mutate: jest.fn() }),
  fetchConversationMessages: async () => [],
  getStableMessages: jest.requireActual('~/data-provider/Messages/queries').getStableMessages,
  useStreamStatus: () => ({
    data: mockStatus,
    dataUpdatedAt: 1,
    isSuccess: true,
    isFetching: false,
  }),
  useActiveJobs: () => ({ data: { activeJobIds: [] }, dataUpdatedAt: 1 }),
  useAgentQueuedTurns: () => ({ data: [], dataUpdatedAt: 1 }),
  isQueuedTurnSuccessorOwed: () => false,
  ACTIVE_JOBS_SUCCESSOR_GRACE_MS: 1,
  extendActiveJobsGrace: jest.fn(),
  streamStatusQueryKey: (conversationId: string) => ['streamStatus', conversationId],
}));

const getMessages = (): TMessage[] => [];
const setConversation = jest.fn();

function Review() {
  const { registerToolCall, setDecision } = useApprovalContext();
  const { submitToolApproval } = useResumeSubmit();
  return (
    <>
      {(['approve', 'reject'] as const).map((decision) => (
        <button
          key={decision}
          onClick={() => {
            registerToolCall('action-1', 'call-1');
            setDecision('action-1', 'call-1', { tool_call_id: 'call-1', decision });
          }}
        >
          {decision}
        </button>
      ))}
      <button onClick={() => submitToolApproval('action-1')}>{'submit'}</button>
    </>
  );
}

function Attach() {
  useResumeOnLoad(ID, getMessages);
  return null;
}

/** A reader whose last pick here was Full access, opening a chat whose turn runs elsewhere. */
function open(mode: CodeApprovalMode | undefined, codeApprovalMode?: CodeApprovalMode) {
  localStorage.setItem(LocalStorageKeys.LAST_CODE_APPROVAL_MODE, JSON.stringify('fullAccess'));
  mockStatus = {
    active: true,
    streamId: ID,
    status: 'requires_action',
    createdAt: STARTED_AT,
    codeApprovalMode: mode,
  };
  const conversation: TConversation = {
    conversationId: ID,
    endpoint: EModelEndpoint.agents,
    agent_id: 'agent-1',
    title: 'Code',
    createdAt: '',
    updatedAt: '',
    codeApprovalMode,
  };
  const chat: Partial<NonNullable<ContextType<typeof ChatContext>>> = { conversation };
  const store = createStore();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <JotaiProvider store={store}>
        <RecoilRoot>
          <SteerHostTestProvider>
            <ChatHostTestProvider>
              <StreamHostTestProvider>
                <ChatSettingsContext.Provider
                  value={{
                    ...defaultChatSettings,
                    config: { ...defaultChatSettings.config, loaded: true },
                  }}
                >
                  <ChatContext.Provider value={chat as ContextType<typeof ChatContext>}>
                    <ApprovalProvider>
                      <Attach />
                      <Review />
                      <CodeApprovalMenu
                        conversation={conversation}
                        setConversation={setConversation}
                        disabled={false}
                      />
                    </ApprovalProvider>
                  </ChatContext.Provider>
                </ChatSettingsContext.Provider>
              </StreamHostTestProvider>
            </ChatHostTestProvider>
          </SteerHostTestProvider>
        </RecoilRoot>
      </JotaiProvider>
    </QueryClientProvider>,
  );
  return store;
}

const picker = () => screen.getByTestId('code-approval-mode');
const ASK = 'com_ui_code_approval_ask';
const FULL = 'com_ui_code_approval_full_access';

async function decide(decision: 'approve' | 'reject') {
  await userEvent.click(screen.getByText(decision));
  await userEvent.click(screen.getByText('submit'));
  return mockApprove.mock.lastCall?.[0];
}

describe('CodeApprovalMenu on a run this view attached to', () => {
  beforeEach(() => {
    mockApprove.mockReset();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest
      .mocked(dataService.setCodeApprovalMode)
      .mockImplementation(async (conversationId, { mode }) => ({
        conversationId,
        codeApprovalMode: mode,
      }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    localStorage.clear();
  });

  test('shows the mode the run asks under, before and after an approval', async () => {
    open('ask');
    expect(picker()).toHaveTextContent(ASK);

    expect(await decide('approve')).not.toHaveProperty('resumeCodeApprovalMode');
    expect(picker()).toHaveTextContent(ASK);
  });

  test('a mode the conversation still carries does not hide the one the run is on', () => {
    open('ask', 'fullAccess');
    expect(picker()).toHaveTextContent(ASK);
  });

  test('a pick takes over from the run and rides the next approval', async () => {
    open('ask');
    await userEvent.click(picker());
    await userEvent.click(await screen.findByText(FULL));

    await waitFor(() => expect(picker()).toHaveTextContent(FULL));
    expect(dataService.setCodeApprovalMode).toHaveBeenCalledWith(ID, { mode: 'fullAccess' });
    expect(await decide('approve')).toMatchObject({ resumeCodeApprovalMode: 'fullAccess' });
  });

  test("returns to the next turn's mode once the run ends", () => {
    const store = open('ask');
    expect(picker()).toHaveTextContent(ASK);
    act(() => store.set(activeGenerationCreatedAtByConvoId(ID), null));
    expect(picker()).toHaveTextContent(FULL);
  });

  /** The remembered mode is a preference: neither answer to a card may turn it into a grant. */
  test.each(['approve', 'reject'] as const)(
    'a remembered mode is shown but not sent with %s when the server reports none',
    async (decision) => {
      open(undefined);
      expect(picker()).toHaveTextContent(FULL);
      expect(await decide(decision)).not.toHaveProperty('resumeCodeApprovalMode');
    },
  );
});
