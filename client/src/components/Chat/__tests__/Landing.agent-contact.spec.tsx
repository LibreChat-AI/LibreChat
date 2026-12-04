import React from 'react';
import { RecoilRoot } from 'recoil';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import Landing, { resolveCustomWelcome } from '../Landing';
import { onGreetingSettled } from '../welcome';

let mockConversation: Record<string, unknown> | null = null;
let mockAgentsMap: Record<string, any> | undefined;
let mockAssistantMap: Record<string, any> | undefined;
let mockInterfaceConfig: Record<string, unknown> = {};
let mockUser: { name?: string; username?: string } | undefined;
let mockGreeting = 'Welcome';

jest.mock('librechat-data-provider', () => ({
  EModelEndpoint: {
    azureOpenAI: 'azureOpenAI',
    openAI: 'openAI',
  },
}));

jest.mock('@librechat/client', () => ({
  BirthdayIcon: () => <span data-testid="birthday-icon" />,
  TooltipAnchor: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
  SplitText: ({
    text,
    onLetterAnimationComplete,
  }: {
    text: string;
    onLetterAnimationComplete?: () => void;
  }) => (
    <p className="split-parent">
      <span data-split-segment="animated" onClick={onLetterAnimationComplete}>
        {text}
      </span>
    </p>
  ),
}));

jest.mock('~/Providers', () => ({
  useChatContext: () => ({ conversation: mockConversation }),
  useAgentsMapContext: () => mockAgentsMap,
  useAssistantsMapContext: () => mockAssistantMap,
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { interface: mockInterfaceConfig } }),
  useGetEndpointsQuery: () => ({ data: {} }),
}));

jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: mockUser }),
  useGreeting: (name?: string) => (name ? `${mockGreeting}, ${name}` : mockGreeting),
  useLocalize: () => (key: string) => {
    const translations: Record<string, string> = {
      com_agents_contact: 'Contact',
      com_agents_no_contact_available: 'No contact available',
      com_ui_temporary: 'Temporary Chat',
      com_ui_temporary_description:
        "This chat won't appear in your history and will be deleted automatically.",
    };
    return translations[key] || key;
  },
}));

jest.mock('~/utils', () => ({
  CONFIG_HTML_MEDIA_ATTR: {},
  CONFIG_HTML_MEDIA_TAGS: [],
  cn: (...classes: string[]) => classes.filter(Boolean).join(' '),
  createConfigHtmlSanitizer: () => (html: string) => html,
  getIconEndpoint: ({ endpoint }: { endpoint: string }) => endpoint,
  getModelSpec: () => undefined,
  getEntity: ({
    endpoint,
    agentsMap,
    assistantMap,
    agent_id,
    assistant_id,
  }: {
    endpoint: string;
    agentsMap?: Record<string, any>;
    assistantMap?: Record<string, any>;
    agent_id?: string;
    assistant_id?: string;
  }) => {
    if (endpoint === 'agents' && agent_id != null) {
      return { entity: agentsMap?.[agent_id], isAgent: true, isAssistant: false };
    }
    if (assistant_id != null) {
      return { entity: assistantMap?.[assistant_id], isAgent: false, isAssistant: true };
    }
    return { entity: undefined, isAgent: false, isAssistant: false };
  },
}));

jest.mock('~/components/Endpoints/ConvoIcon', () => () => <span data-testid="convo-icon" />);

function renderLanding({
  isTemporary = false,
  centerFormOnLanding = false,
}: { isTemporary?: boolean; centerFormOnLanding?: boolean } = {}) {
  return render(
    <RecoilRoot>
      <ChatSettingsContext.Provider value={{ ...defaultChatSettings, isTemporary }}>
        <Landing centerFormOnLanding={centerFormOnLanding} />
      </ChatSettingsContext.Provider>
    </RecoilRoot>,
  );
}

describe('Landing agent contact', () => {
  beforeEach(() => {
    mockConversation = null;
    mockAgentsMap = undefined;
    mockAssistantMap = undefined;
  });

  it('shows contact for the selected agent from agentsMap', () => {
    mockConversation = {
      endpoint: 'agents',
      agent_id: 'agent-1',
    };
    mockAgentsMap = {
      'agent-1': {
        id: 'agent-1',
        name: 'Portal Remote Agent',
        description: 'Remote Agent Showcase',
        owner_contact: { name: 'Owner User' },
      },
    };

    renderLanding();

    expect(screen.getByText('Portal Remote Agent')).toBeInTheDocument();
    expect(screen.getByText('Remote Agent Showcase')).toBeInTheDocument();
    expect(screen.getByText('Contact:')).toBeInTheDocument();
    expect(screen.getByText('Owner User')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Owner User' })).not.toBeInTheDocument();
  });

  it('renders the email link without inline baseline space beside the contact label', () => {
    mockConversation = {
      endpoint: 'agents',
      agent_id: 'agent-1',
    };
    mockAgentsMap = {
      'agent-1': {
        id: 'agent-1',
        name: 'LibreChat',
        description: 'Contact Danny if you see any errors',
        support_contact: { email: 'messagedaniel@pm.me' },
      },
    };

    renderLanding();

    const link = screen.getByRole('link', { name: 'messagedaniel@pm.me' });
    expect(link).toHaveAttribute('href', 'mailto:messagedaniel@pm.me');
    expect(link).toHaveClass('block');
    expect(link).not.toHaveClass('inline-block');
    expect(screen.getByText('Contact:').parentElement).toHaveClass('items-center');
  });

  it.each([
    ['no contact fields', {}],
    ['a blank support contact', { support_contact: { name: '  ', email: '' } }],
  ])('omits the contact row when the selected agent has %s', (_label, contact) => {
    mockConversation = {
      endpoint: 'agents',
      agent_id: 'agent-1',
    };
    mockAgentsMap = {
      'agent-1': {
        id: 'agent-1',
        name: 'Portal Remote Agent',
        description: 'Remote Agent Showcase',
        ...contact,
      },
    };

    renderLanding();

    expect(screen.getByText('Remote Agent Showcase')).toBeInTheDocument();
    expect(screen.queryByText('Contact:')).not.toBeInTheDocument();
    expect(screen.queryByText('No contact available')).not.toBeInTheDocument();
  });

  it('does not show contact when the selected agent is missing from agentsMap', () => {
    mockConversation = {
      endpoint: 'agents',
      agent_id: 'missing-agent',
      greeting: 'Start chatting',
    };
    mockAgentsMap = {};

    renderLanding();

    expect(screen.queryByText('Contact:')).not.toBeInTheDocument();
    expect(screen.queryByText('No contact available')).not.toBeInTheDocument();
  });

  it('does not show contact for assistants', () => {
    mockConversation = {
      endpoint: 'assistants',
      assistant_id: 'assistant-1',
    };
    mockAssistantMap = {
      'assistant-1': {
        id: 'assistant-1',
        name: 'Assistant',
        description: 'Assistant description',
      },
    };

    renderLanding();

    expect(screen.getByText('Assistant')).toBeInTheDocument();
    expect(screen.queryByText('Contact:')).not.toBeInTheDocument();
  });
});

describe('Landing temporary chat empty state', () => {
  beforeEach(() => {
    mockConversation = null;
    mockAgentsMap = undefined;
    mockAssistantMap = undefined;
  });

  it('replaces the greeting with the temporary chat explanation', () => {
    renderLanding({ isTemporary: true });

    expect(screen.getByText('Temporary Chat')).toBeInTheDocument();
    expect(
      screen.getByText("This chat won't appear in your history and will be deleted automatically."),
    ).toBeInTheDocument();
    expect(screen.queryByText('Welcome')).not.toBeInTheDocument();
    expect(screen.queryByTestId('convo-icon')).not.toBeInTheDocument();
  });

  it('hides the agent identity and contact while temporary', () => {
    mockConversation = {
      endpoint: 'agents',
      agent_id: 'agent-1',
    };
    mockAgentsMap = {
      'agent-1': {
        id: 'agent-1',
        name: 'Portal Remote Agent',
        description: 'Remote Agent Showcase',
        owner_contact: { name: 'Owner User' },
      },
    };

    renderLanding({ isTemporary: true });

    expect(screen.getByText('Temporary Chat')).toBeInTheDocument();
    expect(screen.queryByText('Portal Remote Agent')).not.toBeInTheDocument();
    expect(screen.queryByText('Remote Agent Showcase')).not.toBeInTheDocument();
    expect(screen.queryByText('Contact:')).not.toBeInTheDocument();
  });

  it('keeps the normal greeting when temporary chat is off', () => {
    renderLanding();

    expect(screen.getByText('Welcome')).toBeInTheDocument();
    expect(screen.queryByText('Temporary Chat')).not.toBeInTheDocument();
    expect(screen.getByTestId('convo-icon')).toBeInTheDocument();
  });
});

describe('Landing heading', () => {
  beforeEach(() => {
    mockInterfaceConfig = {};
    mockConversation = { endpoint: 'agents', agent_id: 'agent-1' };
    mockAgentsMap = {
      'agent-1': { id: 'agent-1', name: 'Data Analyst', description: 'Answers SQL questions' },
    };
    mockAssistantMap = undefined;
  });

  it('heads the welcome screen with the selected agent name by default', () => {
    renderLanding();

    expect(screen.getByText('Data Analyst')).toBeInTheDocument();
    expect(screen.queryByText('Welcome')).not.toBeInTheDocument();
  });

  it('greets the user instead when the deployment opts into the greeting heading', () => {
    mockInterfaceConfig = { landingHeading: 'greeting' };

    renderLanding();

    expect(screen.getByText('Welcome')).toBeInTheDocument();
    expect(screen.queryByText('Data Analyst')).not.toBeInTheDocument();
    expect(screen.getByText('Answers SQL questions')).toBeInTheDocument();
    expect(screen.queryByTestId('convo-icon')).not.toBeInTheDocument();
  });

  it('keeps the icon in the default entity heading', () => {
    renderLanding();

    expect(screen.getByTestId('convo-icon')).toBeInTheDocument();
  });

  it('keeps the temporary chat icon in greeting mode', () => {
    mockInterfaceConfig = { landingHeading: 'greeting' };

    const { container } = renderLanding({ isTemporary: true });

    expect(screen.queryByTestId('convo-icon')).not.toBeInTheDocument();
    expect(container.querySelector('.avatar-stroke')).toBeInTheDocument();
  });

  it('uses the configured welcome as the greeting heading', () => {
    mockInterfaceConfig = { landingHeading: 'greeting', customWelcome: 'Hello there' };

    renderLanding();

    expect(screen.getByText('Hello there')).toBeInTheDocument();
    expect(screen.queryByText('Data Analyst')).not.toBeInTheDocument();
  });
});

describe('Landing customWelcome fallback, overflow and settled cue', () => {
  beforeEach(() => {
    mockConversation = null;
    mockAgentsMap = undefined;
    mockAssistantMap = undefined;
    mockInterfaceConfig = {};
    mockUser = undefined;
    mockGreeting = 'Welcome';
  });

  it.each([
    ['Welcome back, {{user.name}}!', 'Ada', 'Welcome', 'Welcome back, Ada!'],
    ['Welcome back, {{user.name}}!', '  Ada  ', 'Welcome', 'Welcome back, Ada!'],
    ['Welcome back, {{user.name}}!', '$&', 'Welcome', 'Welcome back, $&!'],
    ['Welcome back, {{user.name}}!', "$' $$", 'Welcome', "Welcome back, $' $$!"],
    ['Welcome back, {{user.name}}!', '', 'Welcome', 'Welcome back!'],
    ['Welcome back, {{user.name}}!', '   ', 'Welcome', 'Welcome back!'],
    ['Hello {{user.name}}', undefined, 'Welcome', 'Hello'],
    ['Welcome, {{user.name}}, to LibreChat!', '', 'Welcome', 'Welcome to LibreChat!'],
    ['مرحباً، {{user.name}}؟', '', 'Welcome', 'مرحباً؟'],
    ['{{user.name}}', '', 'Good morning', 'Good morning'],
    ['{{user.name}}!', '', 'Good morning', 'Good morning'],
    ['   ', 'Ada', 'Good morning', undefined],
  ])('resolves customWelcome %j with name %j -> %j', (template, name, fallback, expected) => {
    expect(resolveCustomWelcome(template, name, fallback)).toBe(expected);
  });

  it('falls back to username when user.name is empty in customWelcome', () => {
    mockUser = { name: '', username: 'ada_dev' };
    mockInterfaceConfig = { customWelcome: 'Welcome back, {{user.name}}!' };

    renderLanding();

    expect(screen.getByText('Welcome back, ada_dev!')).toBeInTheDocument();
    expect(screen.queryByText(/\{\{user\.name\}\}/)).not.toBeInTheDocument();
  });

  it('strips raw {{user.name}} placeholder when both name and username are empty', () => {
    mockUser = { name: '   ', username: '' };
    mockInterfaceConfig = { customWelcome: 'Welcome back, {{user.name}}!' };

    renderLanding();

    expect(screen.getByText('Welcome back!')).toBeInTheDocument();
    expect(screen.queryByText(/\{\{user\.name\}\}/)).not.toBeInTheDocument();
  });

  it('trims whitespace-only user.name before passing it to useGreeting', () => {
    mockUser = { name: '   ' };

    renderLanding();

    expect(screen.getByText('Welcome')).toBeInTheDocument();
  });

  it('reserves full container width without transition-all or sm:max-h-0 and wraps long descriptions', () => {
    mockConversation = { endpoint: 'agents', agent_id: 'agent-1' };
    mockAgentsMap = {
      'agent-1': {
        id: 'agent-1',
        name: 'Benachrichtigungseinstellungen',
        description:
          'https://extremely-long-unbreakable-enterprise-subdomain.example.com/v1/landing/test',
      },
    };

    const { container } = renderLanding({ centerFormOnLanding: true });
    const outer = container.firstElementChild as HTMLElement;
    const content = outer.firstElementChild as HTMLElement;
    const desc = screen.getByText(/extremely-long-unbreakable/);

    expect(outer).toHaveClass('w-full', 'pt-14', 'sm:h-auto');
    expect(outer.className).not.toContain('transition-all');
    expect(outer.className).not.toContain('sm:max-h-0');
    expect(content).toHaveClass('max-w-full', 'min-w-0');
    expect(content).not.toHaveClass('w-full');
    expect(desc).toHaveClass('max-w-full', 'min-w-0', 'wrap-anywhere');
    expect(desc.parentElement).toHaveClass(
      'max-w-full',
      'sm:max-w-md',
      'min-w-0',
      'motion-reduce:animate-none',
    );
  });

  it('announces greeting settled once using [data-split-segment] coordinates', () => {
    const events: Array<{ clientX: number; clientY: number }> = [];
    const stop = onGreetingSettled((detail) => events.push(detail));

    try {
      const { container } = renderLanding();
      const segment = container.querySelector<HTMLElement>('[data-split-segment]')!;
      segment.getBoundingClientRect = () =>
        ({ left: 100, top: 200, width: 80, height: 40 }) as DOMRect;

      segment.click();
      segment.click();

      expect(events).toEqual([{ clientX: 140, clientY: 220 }]);
    } finally {
      stop();
    }
  });
});
