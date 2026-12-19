import React from 'react';
import '@testing-library/jest-dom';
import { SkillsScope } from 'librechat-data-provider';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import { AgentsMapContext } from '~/Providers/AgentsMapContext';
import { render, screen } from 'test/layout-test-utils';
import ChatView from '../ChatView';

const mockParams = jest.fn();
const mockConversation = jest.fn();
const mockChatFormProps = jest.fn();
const mockChatAgents = jest.fn();
const mockTargetAgent = jest.fn();
const mockAskHostSaveDrafts = jest.fn();
let mockMessages: unknown = null;

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useParams: () => mockParams(),
}));

/** Auth is out of scope for heading selection; keep the shared harness wrappers. */
jest.mock('~/hooks/AuthContext', () => ({
  AuthContextProvider: ({ children }: { children: React.ReactNode }) => children,
  useAuthContext: () => ({ isAuthenticated: false, user: null, roles: {} }),
}));

jest.mock('~/hooks/Chat/target', () => ({
  __esModule: true,
  default: () => ({
    ready: true,
    pending: false,
    failed: false,
    retry: jest.fn(),
    agent: mockTargetAgent(),
  }),
}));

jest.mock('~/data-provider', () => ({
  useCachedMessages: () => ({ data: null }),
  useProjectQuery: () => ({ data: undefined }),
}));

/**
 * Heading selection only needs route params + conversation state. Stub the session so the
 * suite can inject matching vs stale IDs without standing up the chat host, SSE, message trees,
 * or full ChatRoute synchronization.
 */
jest.mock('@librechat/chat/react', () => {
  const actual = jest.requireActual('@librechat/chat/react');
  return {
    ...actual,
    ChatSessionProvider: ({ children }: { children: React.ReactNode }) => (
      <actual.ChatContext.Provider value={{ conversation: mockConversation() }}>
        {children}
      </actual.ChatContext.Provider>
    ),
    useChatSessionMessages: () => ({ messages: mockMessages, isLoading: false }),
  };
});

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => (key === 'com_ui_new_chat' ? 'New chat' : key),
  useAddedResponse: () => ({}),
}));

jest.mock('../Watching', () => ({ __esModule: true, default: () => null }));
jest.mock('../IntegrationAskProvider', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('../Presentation', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('../Header', () => ({ __esModule: true, default: () => <div /> }));
let mockConfiguredFooter = false;
let mockLandingFooter: boolean | 'composer' = true;
jest.mock('../Footer', () => ({
  __esModule: true,
  default: ({ configuredOnly }: { configuredOnly?: boolean }) => (
    <div data-testid={configuredOnly ? 'configured-footer' : 'landing-footer'} />
  ),
  useConfiguredFooter: () => mockConfiguredFooter,
  useLandingFooter: () => mockLandingFooter,
}));
jest.mock('../Landing', () => ({ __esModule: true, default: () => <div /> }));
jest.mock('~/components/Lia', () => ({ __esModule: true, default: () => null }));
jest.mock('../Messages/load', () => {
  const { useContext } = jest.requireActual('react');
  const { ConversationFilesContext } = jest.requireActual('~/Providers/MediaContext');
  function ConversationFilesProbe() {
    const files = useContext(ConversationFilesContext) as
      | { byName?: ReadonlyMap<string, unknown> }
      | ReadonlyMap<string, unknown>
      | undefined;
    const map = files && 'byName' in files ? files.byName : (files as ReadonlyMap<string, unknown>);
    return <div data-testid="conversation-files">{[...(map?.keys() ?? [])].join(',')}</div>;
  }
  return {
    ...jest.requireActual('../Messages/load'),
    renderMessages: () => <ConversationFilesProbe />,
  };
});
jest.mock('../Input/ChatForm', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) => {
    mockChatFormProps(props);
    mockAskHostSaveDrafts(jest.requireActual('@librechat/chat/react').useAskAnswerHost());
    mockChatAgents(jest.requireActual('~/Providers/AgentsMapContext').useAgentsMapContext());
    return <div />;
  },
}));
jest.mock('../Input/ConversationStarters', () => ({ __esModule: true, default: () => <div /> }));
jest.mock('~/components/Projects/ProjectBadge', () => ({
  __esModule: true,
  default: ({ projectId }: { projectId: string }) => <div data-testid={`project-${projectId}`} />,
}));

test('keeps the selected agent catalog skill scope when its chat summary arrives', () => {
  mockParams.mockReturnValue({});
  mockConversation.mockReturnValue(null);
  const basic = {
    id: 'agent-1',
    name: 'Current name',
    description: null,
    created_at: 0,
    avatar: null,
    provider: 'openai',
    model: 'gpt-4o',
    model_parameters: {},
  };
  const skills = {
    skills_enabled: true,
    skills_scope: SkillsScope.selected,
    skills: ['skill-1'],
  };
  const map = {
    'agent-1': {
      ...basic,
      ...skills,
      name: 'Cached name',
      model_parameters: {
        temperature: 1,
        maxContextTokens: 4096,
        max_context_tokens: 4096,
        max_output_tokens: 1024,
        top_p: 1,
        frequency_penalty: 0,
        presence_penalty: 0,
      },
    },
  };

  mockTargetAgent.mockReturnValue(basic);
  try {
    render(
      <AgentsMapContext.Provider value={map}>
        <ChatView />
      </AgentsMapContext.Provider>,
    );

    expect(mockChatAgents).toHaveBeenLastCalledWith({
      'agent-1': { ...basic, ...skills },
    });
  } finally {
    mockTargetAgent.mockReset();
  }
});

describe('ChatView page heading', () => {
  beforeEach(() => {
    mockParams.mockReturnValue({});
    mockConversation.mockReturnValue(null);
  });

  test('exposes a single h1 to assistive technology', () => {
    render(<ChatView />);

    const headings = screen.getAllByRole('heading', { level: 1 });
    expect(headings).toHaveLength(1);
  });

  test('announces a localized new chat heading on the landing page', () => {
    render(<ChatView />);

    expect(screen.getByRole('heading', { level: 1, name: 'New chat' })).toBeInTheDocument();
  });

  test('uses the conversation title once a conversation is open', () => {
    mockParams.mockReturnValue({ conversationId: 'convo-1' });
    mockConversation.mockReturnValue({ conversationId: 'convo-1', title: 'Deploy checklist' });

    render(<ChatView />);

    expect(screen.getByRole('heading', { level: 1, name: 'Deploy checklist' })).toBeInTheDocument();
  });

  test('falls back to the localized heading when a title is blank', () => {
    mockParams.mockReturnValue({ conversationId: 'convo-1' });
    mockConversation.mockReturnValue({ conversationId: 'convo-1', title: '   ' });

    render(<ChatView />);

    expect(screen.getByRole('heading', { level: 1, name: 'New chat' })).toBeInTheDocument();
  });

  test('prefers the localized heading over a stale title on the landing page', () => {
    mockConversation.mockReturnValue({ conversationId: 'new', title: 'New Chat' });

    render(<ChatView />);

    expect(screen.getByRole('heading', { level: 1, name: 'New chat' })).toBeInTheDocument();
  });

  test('ignores a Recoil title that belongs to a different conversation than the route', () => {
    mockParams.mockReturnValue({ conversationId: 'convo-2' });
    mockConversation.mockReturnValue({ conversationId: 'convo-1', title: 'Previous chat' });

    render(<ChatView />);

    expect(screen.getByRole('heading', { level: 1, name: 'New chat' })).toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { level: 1, name: 'Previous chat' }),
    ).not.toBeInTheDocument();
  });
});

describe('ChatView conversation files', () => {
  afterEach(() => {
    mockMessages = null;
  });

  test('publishes files from earlier messages to the content subtree', () => {
    mockParams.mockReturnValue({ conversationId: 'convo-1' });
    mockConversation.mockReturnValue({ conversationId: 'convo-1' });
    mockMessages = [
      {
        messageId: 'm1',
        parentMessageId: '00000000-0000-0000-0000-000000000000',
        conversationId: 'convo-1',
        text: 'make a deck',
        attachments: [{ filename: 'deck.pptx', filepath: '/api/files/d/deck.pptx', file_id: 'a' }],
      },
      {
        messageId: 'm2',
        parentMessageId: 'm1',
        conversationId: 'convo-1',
        text: 'thanks',
      },
    ];

    render(<ChatView />);

    expect(screen.getByTestId('conversation-files')).toHaveTextContent('deck.pptx');
  });
});

describe('ChatView composer preferences', () => {
  beforeEach(() => {
    mockParams.mockReturnValue({});
    mockConversation.mockReturnValue(null);
    mockChatFormProps.mockClear();
    localStorage.clear();
  });

  /** ChatForm used to read this preference itself via `useRecoilValue(store.enterToSend)`,
   *  reaching into app-global state the composer only consumes. ChatView now owns the
   *  read and passes it down, the same boundary `showComposerTips` already follows. */
  test('reads the persisted enterToSend preference and passes it into ChatForm', () => {
    localStorage.setItem('enterToSend', JSON.stringify(false));

    render(<ChatView />);

    expect(mockChatFormProps).toHaveBeenCalledWith(expect.objectContaining({ enterToSend: false }));
  });

  /** The same boundary for the dictation preferences: ChatForm consumes them
   *  but ChatView owns the reads. */
  test('passes the persisted Auto Send Text preference and the speech init state', () => {
    localStorage.setItem('autoSendText', JSON.stringify(3));

    render(<ChatView />);

    expect(mockChatFormProps).toHaveBeenCalledWith(
      expect.objectContaining({ autoSendText: 3, speechSettingsInitialized: false }),
    );
  });

  test.each([true, false])('passes routePending=%p into ChatForm', (routePending) => {
    render(<ChatView routePending={routePending} />);
    expect(mockChatFormProps).toHaveBeenCalledWith(expect.objectContaining({ routePending }));
  });

  test('falls back to the atom default when nothing is persisted', () => {
    render(<ChatView />);

    expect(mockChatFormProps).toHaveBeenCalledWith(expect.objectContaining({ enterToSend: true }));
  });
});

describe('ChatView composer column', () => {
  beforeEach(() => {
    mockParams.mockReturnValue({ conversationId: 'convo-1' });
    mockConversation.mockReturnValue({ conversationId: 'convo-1', title: 'Deploy checklist' });
  });

  /* The composer's in-flight steer overlay is painted above the composer's top
     edge, so a scroll container here would clip it out of sight for the whole
     run. The gutter that lines the column up with the messages has to be
     reserved with padding instead. */
  test('reserves the message column gutter without becoming a scroll container', () => {
    const { container } = render(<ChatView />);

    const composerColumn = container.querySelector('.scrollbar-gutter-spacer');

    expect(composerColumn).not.toBeNull();
    expect(composerColumn).not.toHaveClass('overflow-y-auto');
    expect(composerColumn).not.toHaveClass('scrollbar-gutter-stable');
  });

  test('layers composer overlays above positioned tool glyphs in the message column', () => {
    const { container } = render(<ChatView />);

    const composerColumn = container.querySelector('.scrollbar-gutter-spacer');

    expect(composerColumn).toHaveClass('[view-transition-name:chat-form]');
    expect(composerColumn).toHaveClass('relative', 'z-10');
  });
});

describe('ChatView draft saving', () => {
  beforeEach(() => {
    mockParams.mockReturnValue({});
    mockConversation.mockReturnValue(null);
    mockAskHostSaveDrafts.mockReset();
  });

  /** A host that supplies its own chat settings drives ask-answer draft saving too. */
  test.each([true, false])('hands the host saveDrafts=%s to ask-answer drafts', (saveDrafts) => {
    render(
      <ChatSettingsContext.Provider value={{ ...defaultChatSettings, saveDrafts }}>
        <ChatView />
      </ChatSettingsContext.Provider>,
    );

    expect(mockAskHostSaveDrafts).toHaveBeenLastCalledWith(saveDrafts);
  });
});

describe('ChatView landing footer', () => {
  beforeEach(() => {
    mockParams.mockReturnValue({});
    mockConversation.mockReturnValue(null);
    mockConfiguredFooter = false;
    mockLandingFooter = true;
    mockChatFormProps.mockClear();
  });

  test('renders the full footer beneath the welcome screen by default', () => {
    render(<ChatView />);

    expect(screen.getByTestId('landing-footer')).toBeInTheDocument();
    expect(screen.queryByTestId('configured-footer')).not.toBeInTheDocument();
    expect(mockChatFormProps).toHaveBeenLastCalledWith(
      expect.objectContaining({ footerBelow: true }),
    );
  });

  test('gives the footer its own room when the deployment places it under the composer', () => {
    mockLandingFooter = 'composer';

    render(<ChatView />);

    expect(screen.getByTestId('landing-footer')).toBeInTheDocument();
    expect(mockChatFormProps).toHaveBeenLastCalledWith(
      expect.objectContaining({ footerBelow: false }),
    );
  });

  test('drops the welcome screen footer when the deployment turns it off', () => {
    mockLandingFooter = false;

    render(<ChatView />);

    expect(screen.queryByTestId('landing-footer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('configured-footer')).not.toBeInTheDocument();
    expect(mockChatFormProps).toHaveBeenLastCalledWith(
      expect.objectContaining({ footerBelow: false }),
    );
  });

  test('keeps a configured footer on the welcome screen when the full footer is off', () => {
    mockLandingFooter = false;
    mockConfiguredFooter = true;

    render(<ChatView />);

    expect(screen.queryByTestId('landing-footer')).not.toBeInTheDocument();
    expect(screen.getByTestId('configured-footer')).toBeInTheDocument();
    expect(mockChatFormProps).toHaveBeenLastCalledWith(
      expect.objectContaining({ footerBelow: true }),
    );
  });
});

describe('ChatView project badge', () => {
  beforeEach(() => {
    mockParams.mockReturnValue({ conversationId: 'convo-1' });
  });

  test('pins the conversation project above a column that leaves room for it', () => {
    mockConversation.mockReturnValue({ conversationId: 'convo-1', chatProjectId: 'atlas' });

    const { container } = render(<ChatView />);

    expect(screen.getByTestId('project-atlas')).toBeInTheDocument();
    expect(container.querySelector('[data-chat-pane="0"]')).toHaveClass('pt-9');
  });

  test('leaves the column unpadded for a conversation outside any project', () => {
    mockConversation.mockReturnValue({ conversationId: 'convo-1' });

    const { container } = render(<ChatView />);

    expect(screen.queryByTestId(/^project-/)).not.toBeInTheDocument();
    expect(container.querySelector('[data-chat-pane="0"]')).not.toHaveClass('pt-9');
  });
});
