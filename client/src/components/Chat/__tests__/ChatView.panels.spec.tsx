import React from 'react';
import '@testing-library/jest-dom';
import { useSetAtom } from 'jotai';
import { useSetRecoilState } from 'recoil';
import { QueryKeys } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import { act, fireEvent } from '@testing-library/react';
import { sideChatAtom, activeSubagentPanel } from '@librechat/chat/react';
import type { TConversation, TMessage } from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import { SubagentIndexHostProvider } from 'test/streamHost';
import { render, screen } from 'test/layout-test-utils';
import { ChatSurfaceHarness } from 'test/harness';
import ChatView from '../ChatView';
import store from '~/store';

/** What a surface is told of the ask host around it, as text. */
function mockAskHost(name: string) {
  const { useAskAnswerHost, useLiveAskPauses } =
    jest.requireActual<typeof import('@librechat/chat/react')>('@librechat/chat/react');
  return function AskProbe() {
    return (
      <output aria-label={name}>
        {JSON.stringify({ saveDrafts: useAskAnswerHost(), pauses: useLiveAskPauses() })}
      </output>
    );
  };
}

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useParams: () => ({ conversationId: 'convo-1' }),
}));

jest.mock('~/hooks/AuthContext', () => ({
  AuthContextProvider: ({ children }: { children: React.ReactNode }) => children,
  useAuthContext: () => ({ isAuthenticated: false, user: null, roles: {} }),
}));

jest.mock('~/hooks/Chat/target', () => ({
  __esModule: true,
  default: () => ({ ready: true, pending: false, failed: false, retry: jest.fn() }),
}));

jest.mock('~/data-provider', () => ({
  useAnsweringRun: () => undefined,
  useProjectQuery: () => ({ data: undefined }),
  useGetStartupConfig: () => ({ data: undefined, isSuccess: false }),
  useParentSubagentsQuery: () => ({ data: undefined, refetch: jest.fn() }),
  /** The app's real reader of the message cache. */
  useCachedMessages: (...args: unknown[]) =>
    jest.requireActual('~/data-provider').useCachedMessages(...args),
}));

jest.mock('@librechat/chat/react', () => {
  const actual = jest.requireActual('@librechat/chat/react');
  return {
    ...actual,
    ChatSessionProvider: ({ children }: { children: React.ReactNode }) => (
      <actual.ChatContext.Provider value={{ conversation: { conversationId: 'convo-1' } }}>
        {children}
      </actual.ChatContext.Provider>
    ),
    useChatSessionMessages: () => ({
      messages: jest.requireActual('~/data-provider').useCachedMessages('convo-1').data ?? null,
      isLoading: false,
    }),
  };
});

/** The two panels and the list stand in for themselves; where they are mounted is the subject. */
jest.mock('@librechat/chat/components', () => {
  return {
    ...jest.requireActual('@librechat/chat/components'),
    ChatScreen: mockAskHost('list'),
    loadSubagentThreadPanel: () => Promise.resolve({ default: mockAskHost('panel') }),
    loadSideChatPanel: () => Promise.resolve({ default: mockAskHost('panel') }),
  };
});

/** The mocked panels draw no message rows, so they need no app message hosts. */
jest.mock('~/components/Chat/Messages/hosts', () => ({}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAddedResponse: () => ({}),
}));

jest.mock('~/hooks/Artifacts/useArtifactsRegistryLifetime', () => ({
  __esModule: true,
  default: jest.fn(),
}));
jest.mock('~/hooks/Chat/scheduled', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('~/components/Chat/Input/Files/DragDropWrapper', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('~/components/SidePanel', () => ({
  SidePanelGroup: ({ panel, children }: { panel: React.ReactNode; children: React.ReactNode }) => (
    <div>
      {children}
      {panel}
    </div>
  ),
}));
jest.mock('../Footer', () => ({
  __esModule: true,
  default: () => null,
  useConfiguredFooter: () => false,
  useLandingFooter: () => true,
}));

const paused: TMessage[] = [
  {
    messageId: 'reply-1',
    parentMessageId: 'prompt-1',
    conversationId: 'convo-1',
    text: '',
    isCreatedByUser: false,
    content: [
      {
        type: 'ask_user_question',
        ask_user_question: {
          actionId: 'action-1',
          question: { question: 'Ready?' },
          tool_call_id: 'call-1',
        },
      },
    ],
  },
];

const panels = ['subagent', 'side chat'];
let client: QueryClient;

/** Opens each panel as the app does: through the atom that names what the slot shows. */
function Openers() {
  client = useQueryClient();
  const setConversation = useSetRecoilState(store.conversationByIndex(0));
  const openSubagent = useSetAtom(activeSubagentPanel);
  const openSideChat = useSetAtom(sideChatAtom);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setConversation({ conversationId: 'convo-1' } as TConversation);
          openSubagent({
            host: 'conversation',
            parentConversationId: 'convo-1',
            parentMessageId: 'reply-1',
            toolCallId: 'call-0',
            partIndex: 0,
            subagentType: 'researcher',
            initialProgress: 1,
            isSubmitting: false,
          });
        }}
      >
        {panels[0]}
      </button>
      <button
        type="button"
        onClick={() => {
          setConversation({ conversationId: 'convo-1' } as TConversation);
          openSideChat({ conversation: { conversationId: 'side-1' } as TConversation });
        }}
      >
        {panels[1]}
      </button>
    </>
  );
}

const told = (name: string) => JSON.parse(screen.getByLabelText(name).textContent ?? '');

describe('ChatView panels', () => {
  test.each(panels)(
    'tells the %s panel of saved drafts and live questions, as it tells the list',
    async (panel) => {
      render(
        <ChatSettingsContext.Provider value={{ ...defaultChatSettings, saveDrafts: true }}>
          <ChatSurfaceHarness>
            <SubagentIndexHostProvider>
              <Openers />
              <ChatView />
            </SubagentIndexHostProvider>
          </ChatSurfaceHarness>
        </ChatSettingsContext.Provider>,
      );
      fireEvent.click(screen.getByRole('button', { name: panel }));
      await screen.findByLabelText('panel');
      await act(async () => {
        client.setQueryData([QueryKeys.messages, 'convo-1'], paused);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      const expected = { saveDrafts: true, pauses: { ids: ['call-1'], hasUnattributed: false } };
      expect(told('list')).toEqual(expected);
      expect(told('panel')).toEqual(expected);
    },
  );
});
