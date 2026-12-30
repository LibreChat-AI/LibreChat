import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import { useResumeOnLoad } from '@librechat/chat/react';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { EModelEndpoint, LocalStorageKeys, dataService, request } from 'librechat-data-provider';
import {
  activeGenerationCreatedAtByConvoId,
  attachRunApprovalAtom,
  runApprovalFamily,
} from '@librechat/chat/react';
import type { CodeApprovalMode, TConversation, TMessage } from 'librechat-data-provider';
import type { StreamStatusResponse } from '@librechat/chat';
import type { ContextType } from 'react';
import ApprovalProvider, {
  useResumeSubmit,
  useApprovalContext,
} from '~/components/Chat/Messages/Content/ApprovalContext';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import { recordSavedApproval } from '~/utils/draftApproval';
import { StreamHostTestProvider } from 'test/streamHost';
import { SteerHostTestProvider } from 'test/steerHost';
import { ChatContext } from '~/Providers/ChatContext';
import { ChatHostTestProvider } from 'test/chatHost';
import CodeApprovalMenu from '../CodeApprovalMenu';

const ID = 'conversation-1';
const STARTED_AT = 1000;

/** Only the HTTP calls are replaced: the status read, the resume POST and the mode save. */
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: { ...actual.dataService, setCodeApprovalMode: jest.fn() },
    request: { ...actual.request, get: jest.fn(), authenticatedFetch: jest.fn() },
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
  useSubmitToolApprovalMutation: jest.requireActual('~/data-provider/SSE/mutations')
    .useSubmitToolApprovalMutation,
  useSubmitAskAnswerMutation: () => ({ mutateAsync: jest.fn() }),
  useSubmitToolInputsMutation: () => ({ mutateAsync: jest.fn() }),
  fetchConversationMessages: async () => [],
  getStableMessages: jest.requireActual('~/data-provider/Messages/queries').getStableMessages,
  useStreamStatus: jest.requireActual('~/data-provider/SSE/queries').useStreamStatus,
  useActiveJobs: () => ({ data: { activeJobIds: [] }, dataUpdatedAt: 1 }),
  useAgentQueuedTurns: () => ({ data: [], dataUpdatedAt: 1 }),
  isQueuedTurnSuccessorOwed: () => false,
  ACTIVE_JOBS_SUCCESSOR_GRACE_MS: 1,
  extendActiveJobsGrace: jest.fn(),
  streamStatusQueryKey: jest.requireActual('~/data-provider/SSE/queries').streamStatusQueryKey,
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

const pausedRun = (codeApprovalMode?: CodeApprovalMode): StreamStatusResponse => ({
  active: true,
  streamId: ID,
  status: 'requires_action',
  createdAt: STARTED_AT,
  codeApprovalMode,
});

/** A reader whose last pick here was Full access, opening a chat whose turn runs elsewhere. */
function show(codeApprovalMode?: CodeApprovalMode, client = new QueryClient()) {
  localStorage.setItem(LocalStorageKeys.LAST_CODE_APPROVAL_MODE, JSON.stringify('fullAccess'));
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
    <QueryClientProvider client={client}>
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

/** Opens the chat and waits until the status has attached this view to the run. */
async function open(mode?: CodeApprovalMode, codeApprovalMode?: CodeApprovalMode) {
  jest.mocked(request.get).mockResolvedValue(pausedRun(mode));
  const store = show(codeApprovalMode);
  await waitFor(() => expect(store.get(activeGenerationCreatedAtByConvoId(ID))).toBe(STARTED_AT));
  expect(request.get).toHaveBeenCalledWith(
    expect.stringContaining(`/api/agents/chat/status/${ID}`),
    expect.anything(),
  );
  return store;
}

const picker = () => screen.getByTestId('code-approval-mode');
const ASK = 'com_ui_code_approval_ask';
const FULL = 'com_ui_code_approval_full_access';
const EDITS = 'com_ui_code_approval_accept_edits';

async function pick(label: string) {
  await userEvent.click(picker());
  await userEvent.click(await screen.findByText(label));
  await waitFor(() => expect(picker()).toHaveTextContent(label));
}

/** Answers the card and returns the body of the resume request it sent. */
async function decide(decision: 'approve' | 'reject') {
  await userEvent.click(screen.getByText(decision));
  await userEvent.click(screen.getByText('submit'));
  await waitFor(() => expect(request.authenticatedFetch).toHaveBeenCalledTimes(1));
  const [url, init] = jest.mocked(request.authenticatedFetch).mock.lastCall ?? [];
  expect(url).toContain('/api/agents/chat/resume');
  const body: Record<string, unknown> = JSON.parse(String(init?.body));
  expect(body).toMatchObject({ decisions: [{ tool_call_id: 'call-1', decision }] });
  return body;
}

describe('CodeApprovalMenu on a run this view attached to', () => {
  beforeEach(() => {
    jest.mocked(request.get).mockReset();
    jest
      .mocked(request.authenticatedFetch)
      .mockReset()
      .mockResolvedValue({
        ok: true,
        text: async () => JSON.stringify({ streamId: ID, status: 'resuming' }),
      } as Response);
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
    await open('ask');
    expect(picker()).toHaveTextContent(ASK);

    expect(await decide('approve')).not.toHaveProperty('resumeCodeApprovalMode');
    expect(picker()).toHaveTextContent(ASK);
  });

  test('a mode the conversation still carries does not hide the one the run is on', async () => {
    await open('ask', 'fullAccess');
    expect(picker()).toHaveTextContent(ASK);
  });

  test('does not send a stale saved choice when the attached run reports Ask', async () => {
    const client = new QueryClient();
    recordSavedApproval(client, ID, 'fullAccess');
    jest.mocked(request.get).mockResolvedValue(pausedRun('ask'));
    const store = show('fullAccess', client);

    await waitFor(() => expect(store.get(activeGenerationCreatedAtByConvoId(ID))).toBe(STARTED_AT));
    expect(picker()).toHaveTextContent(ASK);
    expect(await decide('reject')).not.toHaveProperty('resumeCodeApprovalMode');
  });

  test('a pick takes over from the run and rides the next approval', async () => {
    await open('ask');
    await pick(FULL);
    expect(dataService.setCodeApprovalMode).toHaveBeenCalledWith(ID, { mode: 'fullAccess' });
    expect(await decide('approve')).toMatchObject({ resumeCodeApprovalMode: 'fullAccess' });
  });

  test('keeps a failed Ask save when a later attach still reports Full access', async () => {
    const client = new QueryClient();
    jest.mocked(request.get).mockResolvedValue(pausedRun('fullAccess'));
    const store = show('fullAccess', client);
    await waitFor(() => expect(store.get(activeGenerationCreatedAtByConvoId(ID))).toBe(STARTED_AT));
    jest
      .mocked(dataService.setCodeApprovalMode)
      .mockRejectedValueOnce({ response: { status: 404 } });

    await userEvent.click(picker());
    await userEvent.click(await screen.findByText(ASK));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    act(() =>
      store.set(attachRunApprovalAtom, {
        conversationId: ID,
        createdAt: STARTED_AT,
        mode: 'fullAccess',
        askedAt: Date.now() + 1,
      }),
    );

    expect(store.get(runApprovalFamily(ID))).toEqual({
      pick: { conversationId: ID, mode: 'ask', generationCreatedAt: STARTED_AT },
    });
    expect(await decide('reject')).toMatchObject({ resumeCodeApprovalMode: 'ask' });
  });

  test('a failed Full access pick does not carry forward to a newer Ask generation', async () => {
    const store = await open('ask');
    jest
      .mocked(dataService.setCodeApprovalMode)
      .mockRejectedValueOnce({ response: { status: 404 } });
    await pick(FULL);
    act(() => {
      store.set(attachRunApprovalAtom, {
        conversationId: ID,
        createdAt: STARTED_AT + 1,
        mode: 'ask',
        askedAt: Date.now() + 1,
      });
      store.set(activeGenerationCreatedAtByConvoId(ID), STARTED_AT + 1);
    });

    expect(picker()).toHaveTextContent(ASK);
    expect(await decide('reject')).not.toHaveProperty('resumeCodeApprovalMode');
  });

  test('a pick made while the status is being read is not replaced by it', async () => {
    let answer: (status: StreamStatusResponse) => void = () => undefined;
    jest.mocked(request.get).mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const store = show();
    await waitFor(() => expect(request.get).toHaveBeenCalled());
    await pick(EDITS);
    await act(async () => answer(pausedRun('ask')));

    await waitFor(() => expect(store.get(activeGenerationCreatedAtByConvoId(ID))).toBe(STARTED_AT));
    expect(picker()).toHaveTextContent(EDITS);
  });

  test("returns to the next turn's mode once the run ends", async () => {
    const store = await open('ask');
    expect(picker()).toHaveTextContent(ASK);
    act(() => store.set(activeGenerationCreatedAtByConvoId(ID), null));
    expect(picker()).toHaveTextContent(FULL);
  });

  /** The remembered mode is a preference: neither answer to a card may turn it into a grant. */
  test.each(['approve', 'reject'] as const)(
    'a remembered mode is shown but not sent with %s when the server reports none',
    async (decision) => {
      await open();
      expect(picker()).toHaveTextContent(FULL);
      expect(await decide(decision)).not.toHaveProperty('resumeCodeApprovalMode');
    },
  );
});
