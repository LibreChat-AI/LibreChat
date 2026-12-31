import React, { useMemo, useState } from 'react';
import { getDefaultStore, useAtom } from 'jotai';
import { filesFamily, isSubmittingFamily, resetSubmitting } from '@librechat/chat/react';
import '@testing-library/jest-dom';
import { RecoilRoot } from 'recoil';
import { DndProvider } from 'react-dnd';
import { useForm } from 'react-hook-form';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { BrowserRouter as Router } from 'react-router-dom';
import { render, screen, configure } from '@testing-library/react';
import { QueryKeys, EModelEndpoint } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TFile, TConversation } from 'librechat-data-provider';
import type { CodeWorkspaceResult } from '~/hooks';
import type { ChatFormValues } from '~/common';
import { ChatContext, ChatFormProvider } from '~/Providers';
import { sessionWorkspaceSlot } from '../../Session/state';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { SteerHostTestProvider } from 'test/steerHost';
import { stubRequests } from 'test/requests';
import ChatForm from '../ChatForm';

/** This harness has no message cache, which the usage indicator reads. */
stubRequests({ interface: { contextUsage: false }, modelSpecs: { list: [] } });

jest.mock('~/hooks/Agents/useCodeApprovalMode', () => ({
  __esModule: true,
  ...jest.requireActual('~/hooks/Agents/useCodeApprovalMode'),
  default: () => ({
    available: true,
    modes: ['ask', 'acceptEdits'],
    selected: 'ask',
    readInputs: () => ({ conversation: null, reachable: { agents: [], complete: true } }),
  }),
}));

let mockRecovery: CodeWorkspaceResult['recovery'];
jest.mock('~/hooks/Agents/useCodeWorkspace', () => {
  const { default: useActual } = jest.requireActual('~/hooks/Agents/useCodeWorkspace');
  function useCodeWorkspace(...args: unknown[]) {
    const workspace = useActual(...args);
    return mockRecovery ? { ...workspace, visible: true, recovery: mockRecovery } : workspace;
  }
  return { __esModule: true, default: useCodeWorkspace };
});

/** `CodeApprovalMenu` loads on demand, so the first render waits on its module load, which on a busy
 *  runner outlasts Testing Library's 1 s default. Stay inside the 20 s each test allows. */
configure({ asyncUtilTimeout: 10000 });

const conversation = {
  conversationId: 'conversation-1',
  endpoint: EModelEndpoint.agents,
  agent_id: 'agent-1',
  title: 'Code',
} as TConversation;

function Harness() {
  const [files, setFiles] = useAtom(filesFamily(0));
  const [isSubmitting] = useAtom(isSubmittingFamily(0));
  const [, setFilesLoading] = useState(false);
  const methods = useForm<ChatFormValues>({ defaultValues: { text: '' } });

  const chatHelpers = useMemo(
    () =>
      ({
        index: 0,
        conversation,
        setConversation: () => undefined,
        files,
        setFiles,
        isSubmitting,
        setIsSubmitting: () => undefined,
        filesLoading: false,
        setFilesLoading,
        newConversation: () => undefined,
        handleStopGenerating: () => undefined,
        stopGenerating: () => undefined,
        getMessages: () => undefined,
        setMessages: () => undefined,
        ask: () => undefined,
        regenerate: () => undefined,
        setSiblingIdx: () => undefined,
        abortScroll: false,
        setAbortScroll: () => undefined,
        preset: null,
        setPreset: () => undefined,
        optionSettings: {},
        setOptionSettings: () => undefined,
        handleRegenerate: () => undefined,
        handleContinue: () => undefined,
      }) as unknown as React.ContextType<typeof ChatContext>,
    [files, setFiles, isSubmitting],
  );

  return (
    <ChatFormProvider {...methods}>
      <ChatContext.Provider value={chatHelpers}>
        <ChatForm index={0} isLandingPage={false} footerBelow={false} centerFormOnLanding={false} />
      </ChatContext.Provider>
    </ChatFormProvider>
  );
}

function renderComposer({ submitting }: { submitting: boolean }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData<TFile[]>([QueryKeys.files], []);
  queryClient.setQueryData([QueryKeys.endpoints], { [EModelEndpoint.agents]: { order: 0 } });

  return render(
    <QueryClientProvider client={queryClient}>
      <RecoilRoot initializeState={() => getDefaultStore().set(isSubmittingFamily(0), submitting)}>
        <SteerHostTestProvider>
          <Router>
            <AuthContextProvider authConfig={{ loginRedirect: '', test: true }}>
              <DndProvider backend={HTML5Backend}>
                <Harness />
              </DndProvider>
            </AuthContextProvider>
          </Router>
        </SteerHostTestProvider>
      </RecoilRoot>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  resetSubmitting(getDefaultStore());
  getDefaultStore().set(filesFamily(0), new Map());
  getDefaultStore().set(sessionWorkspaceSlot, null);
  mockRecovery = undefined;
});

describe('ChatForm code approval mode', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  test('keeps the mode selector usable while a run is in flight', async () => {
    renderComposer({ submitting: true });

    expect(await screen.findByTestId('code-approval-mode')).toBeEnabled();
  }, 20000);

  test('keeps the mode selector usable between runs', async () => {
    renderComposer({ submitting: false });

    expect(await screen.findByTestId('code-approval-mode')).toBeEnabled();
  }, 20000);
});

test('offers the workspace check again in a chat whose rail holds the workspace menu', async () => {
  const element = document.createElement('div');
  getDefaultStore().set(sessionWorkspaceSlot, { id: 'conversation-1', element, sheet: false });
  mockRecovery = {
    request: { conversationId: 'conversation-1' },
    status: 'error',
    token: Symbol(),
  } as CodeWorkspaceResult['recovery'];
  renderComposer({ submitting: false });

  expect(await screen.findByRole('button', { name: 'Retry workspace check' })).toBeEnabled();
  expect(element).toBeEmptyDOMElement();
}, 20000);
