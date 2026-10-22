import React from 'react';
import { RecoilRoot } from 'recoil';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import store from '~/store/language';
import Landing from '../Landing';

let mockConversation: Record<string, unknown> | null = null;
let mockAgentsMap: Record<string, any> | undefined;
let mockInterfaceConfig: Record<string, unknown> = {};
let mockModelSpec: Record<string, unknown> | undefined;
let mockUser: { name?: string } | undefined;
/** The startup query's state when a test needs it before the config answers or after it fails. */
let mockStartupQuery: { data?: Record<string, unknown>; isError?: boolean } | undefined;

jest.mock('@react-spring/web', () => ({
  easings: {
    easeOutCubic: jest.fn(),
  },
}));

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    EModelEndpoint: {
      azureOpenAI: 'azureOpenAI',
      openAI: 'openAI',
    },
    resolveLocalizedString: actual.resolveLocalizedString,
  };
});

jest.mock('@librechat/client', () => ({
  BirthdayIcon: () => <span data-testid="birthday-icon" />,
  TooltipAnchor: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
  SplitText: ({ text }: { text: string }) => <span>{text}</span>,
  useRemScale: () => 1,
}));

jest.mock('~/Providers', () => ({
  useChatContext: () => ({ conversation: mockConversation }),
  useAgentsMapContext: () => mockAgentsMap,
}));

jest.mock('~/store', () => ({
  __esModule: true,
  default: jest.requireActual('~/store/language').default,
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => mockStartupQuery ?? { data: { interface: mockInterfaceConfig } },
  useGetEndpointsQuery: () => ({ data: {} }),
}));

jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: mockUser }),
  useGreeting: () => 'Welcome',
  useLocalizedConfig: jest.requireActual('~/hooks/useLocalizedConfig').default,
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
  getModelSpec: () => mockModelSpec,
  getEntity: ({
    endpoint,
    agentsMap,
    agent_id,
  }: {
    endpoint: string;
    agentsMap?: Record<string, any>;
    agent_id?: string;
  }) => {
    if (endpoint === 'agents' && agent_id != null) {
      return { entity: agentsMap?.[agent_id], isAgent: true, isAssistant: false };
    }
    return { entity: undefined, isAgent: false, isAssistant: false };
  },
}));

jest.mock('~/components/Endpoints/ConvoIcon', () => () => <span data-testid="convo-icon" />);

function renderLanding({
  isTemporary = false,
  lang,
}: { isTemporary?: boolean; lang?: string } = {}) {
  return render(
    <RecoilRoot initializeState={({ set }) => lang != null && set(store.lang, lang)}>
      <ChatSettingsContext.Provider value={{ ...defaultChatSettings, isTemporary, lang }}>
        <Landing centerFormOnLanding={false} />
      </ChatSettingsContext.Provider>
    </RecoilRoot>,
  );
}

describe('Landing agent contact', () => {
  beforeEach(() => {
    mockConversation = null;
    mockAgentsMap = undefined;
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
});

describe('Landing temporary chat empty state', () => {
  beforeEach(() => {
    mockConversation = null;
    mockAgentsMap = undefined;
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
    mockModelSpec = undefined;
    mockConversation = { endpoint: 'agents', agent_id: 'agent-1' };
    mockAgentsMap = {
      'agent-1': { id: 'agent-1', name: 'Data Analyst', description: 'Answers SQL questions' },
    };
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

  it.each([
    ['es-AR', { en: 'Hello', es: 'Hola' }, 'Hola'],
    ['en-US', { en: 'Hello', es: 'Hola' }, 'Hello'],
    ['fr', { en: 'Hello', es: 'Hola' }, 'Hello'],
    ['fr', {}, 'Welcome'],
  ])('greets a %s interface from the welcome map %j', (lang, customWelcome, expected) => {
    mockInterfaceConfig = { landingHeading: 'greeting', customWelcome };

    renderLanding({ lang });

    expect(screen.getByText(expected)).toBeInTheDocument();
  });

  it('reserves full width on the outer landing container while keeping the content box shrink-to-fit', () => {
    const { container } = renderLanding();
    const outer = container.firstElementChild as HTMLElement;
    const content = outer.firstElementChild as HTMLElement;

    expect(outer).toHaveClass('w-full');
    expect(content).not.toHaveClass('w-full');
  });

  it('resolves localized model spec label and description when showOnLanding is enabled', () => {
    mockConversation = { endpoint: 'openAI', model: 'gpt-4o', spec: 'smart-assistant' };
    mockAgentsMap = undefined;
    mockModelSpec = {
      name: 'smart-assistant',
      showOnLanding: true,
      label: { en: 'Smart Assistant', de: 'Intelligenter Assistent' },
      description: { en: 'Best for reasoning', de: 'Ideal zum Nachdenken' },
      preset: { endpoint: 'openAI', model: 'gpt-4o' },
    };

    renderLanding({ lang: 'de-DE' });

    expect(screen.getByText('Intelligenter Assistent')).toBeInTheDocument();
    expect(screen.getByText('Ideal zum Nachdenken')).toBeInTheDocument();
  });
});

describe('Landing before the startup config answers', () => {
  beforeEach(() => {
    mockConversation = null;
    mockAgentsMap = undefined;
    mockModelSpec = undefined;
  });

  afterEach(() => {
    mockStartupQuery = undefined;
  });

  it('draws no greeting or icon until the config answers, so the default never flashes', () => {
    mockStartupQuery = {};

    renderLanding();

    expect(screen.queryByText('Welcome')).not.toBeInTheDocument();
    expect(screen.queryByTestId('convo-icon')).not.toBeInTheDocument();
  });

  it('greets with the default greeting when the config fails to load', () => {
    mockStartupQuery = { isError: true };

    renderLanding();

    expect(screen.getByText('Welcome')).toBeInTheDocument();
  });
});

describe('Landing user name placeholder', () => {
  beforeEach(() => {
    mockInterfaceConfig = { customWelcome: 'Welcome, {{user.name}}!' };
    mockModelSpec = undefined;
    mockConversation = { endpoint: 'agents', agent_id: 'agent-1' };
  });

  afterEach(() => {
    mockUser = undefined;
  });

  const describeAgent = (description: string) => {
    mockAgentsMap = { 'agent-1': { id: 'agent-1', name: 'Data Analyst', description } };
  };

  it.each([
    ['plain', '{{user.name}}, ask me anything'],
    ['HTML', '<p>{{user.name}}, ask me anything</p>'],
  ])('writes the name exactly as typed into a %s description', (_kind, description) => {
    mockUser = { name: '<b>$& $1 {x}</b>' };
    describeAgent(description);

    const { container } = renderLanding();

    expect(screen.getByText('<b>$& $1 {x}</b>, ask me anything')).toBeInTheDocument();
    expect(container.querySelector('b')).not.toBeInTheDocument();
  });

  it('leaves no placeholder behind for a user without a name', () => {
    mockInterfaceConfig = {
      landingHeading: 'greeting',
      customWelcome: 'Welcome, {{user.name}}!',
    };
    describeAgent('{{user.name}}, ask me anything');

    renderLanding();

    expect(screen.getByText('Welcome!')).toBeInTheDocument();
    expect(screen.getByText('ask me anything')).toBeInTheDocument();
  });
});
