/**
 * @jest-environment jsdom
 */
import * as React from 'react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { QueryClient, QueryObserver, QueryClientProvider } from '@tanstack/react-query';
import type { Agent, TAgentsEndpoint } from 'librechat-data-provider';
import type { UseFormReturn } from 'react-hook-form';
import type { useModelCatalog } from '~/data-provider/Endpoints/models';
import type { AgentForm, AgentModelPanelProps } from '~/common';
import type { InstructionsPromptStatus } from './Instructions';
import { HOLD } from '~/components/ui/Refresh';
import en from '~/locales/en/translation.json';

// Mock toast context - define this after all mocks
let mockShowToast: jest.Mock;
type EndpointQuery = Pick<
  ReturnType<typeof useModelCatalog>['endpointQueries'][string],
  'isFetchedAfterMount' | 'isFetching' | 'isSuccess' | 'isError'
> & { error?: unknown; refetch: jest.Mock };
const createEndpointQuery = (overrides: Partial<EndpointQuery> = {}): EndpointQuery => ({
  isFetchedAfterMount: true,
  isFetching: false,
  isSuccess: true,
  isError: false,
  error: undefined,
  refetch: jest.fn(),
  ...overrides,
});
const createModelsQuery = (
  data: Record<string, string[]>,
  status: Partial<EndpointQuery> = {},
) => ({
  data,
  endpointQueries: Object.fromEntries(
    Object.keys(data).map((endpoint) => [endpoint, createEndpointQuery(status)]),
  ),
});
let mockModelsQuery = createModelsQuery({});
const mockUseModelCatalog = jest.fn<
  ReturnType<typeof createModelsQuery>,
  Parameters<typeof useModelCatalog>
>(() => mockModelsQuery);
let mockModelPanelProps: Pick<
  AgentModelPanelProps,
  'providers' | 'modelsError' | 'modelsReady' | 'modelFailure'
> | null = null;
let mockFormDefaults: Partial<AgentForm> = {};
let mockAgentConfigStatus: InstructionsPromptStatus | undefined;
let mockAgentSelectAgentQueryData: Agent | undefined;
let mockUserRole = 'USER';
let mockHasPermission = true;
let mockPermissionsLoading = false;
let mockPermissionBits: number | undefined;
let mockRolePermissions: Record<string, boolean> = {};
let mockChannelsProps: unknown;
let mockAutomationsProps: unknown;
let mockPersonalApprovalModesEnabled = true;
type AgentConfigFixture = Pick<TAgentsEndpoint, 'allowedProviders'> & {
  channels?: Pick<NonNullable<TAgentsEndpoint['channels']>, 'enabled'>;
};
let mockAgentPanelContext = {
  activePanel: 'builder',
  agentsConfig: {
    allowedProviders: [],
    channels: undefined,
  } as AgentConfigFixture,
  setActivePanel: jest.fn(),
  endpointsConfig: {},
  setCurrentAgentId: jest.fn(),
  agent_id: 'agent-123' as string | undefined,
  revealChat: undefined as ((start: () => void) => void) | undefined,
};

// Mock notification severity enum before other imports
jest.mock('~/common/types', () => ({
  NotificationSeverity: {
    SUCCESS: 'success',
    ERROR: 'error',
    INFO: 'info',
    WARNING: 'warning',
  },
}));

jest.mock('~/store', () => {});

// Mock the data service to control network responses
jest.mock('librechat-data-provider', () => {
  const actualModule = jest.requireActual('librechat-data-provider') as any;
  return {
    ...actualModule,
    dataService: {
      createAgent: jest.fn(),
      updateAgent: jest.fn(),
      uploadAgentAvatar: jest.fn(),
      resetToolApprovalGrants: jest.fn(),
    },
    Tools: actualModule.Tools || {
      execute_code: 'execute_code',
      file_search: 'file_search',
      web_search: 'web_search',
    },
    Constants: actualModule.Constants || {
      EPHEMERAL_AGENT_ID: 'ephemeral',
    },
    SystemRoles: actualModule.SystemRoles || {
      ADMIN: 'ADMIN',
    },
    EModelEndpoint: actualModule.EModelEndpoint || {
      agents: 'agents',
    },
    ResourceType: actualModule.ResourceType || {
      AGENT: 'agent',
    },
    PermissionBits: actualModule.PermissionBits || {
      EDIT: 2,
    },
  };
});

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({
    get showToast() {
      return mockShowToast || jest.fn();
    },
  }),
}));

// Mock other dependencies
jest.mock('~/data-provider/Endpoints/models', () => ({
  useModelCatalog: (...args: Parameters<typeof useModelCatalog>) => mockUseModelCatalog(...args),
}));

jest.mock('librechat-data-provider/react-query', () => ({
  useGetEffectivePermissionsQuery: () => ({
    data: { permissionBits: 0xffffffff }, // All permissions
    isLoading: false,
  }),
  hasPermissions: (_bits: number, _required: number) => true, // Always return true for tests
}));

jest.mock('~/utils', () => ({
  cn: jest.requireActual('~/utils/cn').default,
  createProviderOption: jest.fn((provider: string) => ({ value: provider, label: provider })),
  getAvailableAgentSelection: jest.requireActual('~/utils/agentModelSelection')
    .getAvailableAgentSelection,
  getInitialAgentSelection: jest.requireActual('~/utils/agentModelSelection')
    .getInitialAgentSelection,
  getApiErrorAgentIds: jest.requireActual('~/utils/errors').getApiErrorAgentIds,
  getApiErrorMessage: jest.requireActual('~/utils/errors').getApiErrorMessage,
  getResponseStatus: jest.requireActual('~/utils/errors').getResponseStatus,
  getPictureErrorKey: jest.requireActual('~/utils/errors').getPictureErrorKey,
  validateEmail: jest.requireActual('~/utils/email').validateEmail,
  getDefaultAgentFormValues: jest.fn(() => ({
    id: '',
    name: '',
    description: '',
    model: '',
    provider: '',
    tools: [],
  })),
}));

const mockResetNewConvo = jest.fn();

jest.mock('~/hooks/useResetNewConvo', () => ({
  __esModule: true,
  default: () => mockResetNewConvo,
}));

const mockSelectAgent = jest.fn();
const mockRevealChat = jest.fn();

jest.mock('~/hooks', () => ({
  useSelectAgent: () => ({ onSelect: mockSelectAgent }),
  useGetAgentsConfig: () => ({
    agentsConfig: { toolApproval: { agentModes: mockPersonalApprovalModesEnabled } },
  }),
  useLocalize: () => (key: string) => key,
  useHasAccess: ({ permissionType }: { permissionType: string }) =>
    mockRolePermissions[permissionType] !== false,
  useAuthContext: () => ({ user: { id: 'user-123', role: mockUserRole } }),
  useClockFormat: () => true,
}));

jest.mock('~/hooks/useResourcePermissions', () => ({
  useResourcePermissions: () => ({
    hasPermission: jest.fn((required: number) =>
      mockPermissionBits == null ? mockHasPermission : (mockPermissionBits & required) === required,
    ),
    isLoading: mockPermissionsLoading,
  }),
}));

jest.mock('~/Providers/AgentPanelContext', () => ({
  useAgentPanelContext: () => mockAgentPanelContext,
}));

jest.mock('~/common', () => ({
  isEphemeralAgent: (agentId: string | null | undefined): boolean => {
    return agentId == null || agentId === '' || agentId === 'ephemeral';
  },
  Panel: {
    model: 'model',
    builder: 'builder',
    advanced: 'advanced',
  },
}));

// Mock child components to simplify testing
jest.mock('./InstructionsPromptFields', () => ({
  LoadError: ({ onRetry }: { onRetry: () => void }) => (
    <div role="alert">
      <button type="button" onClick={onRetry}>
        {'Retry agent load'}
      </button>
    </div>
  ),
}));

jest.mock('./Page/Loading', () => () => 'Loading...');

jest.mock('./AgentPanelSkeleton', () => ({
  __esModule: true,
  default: () => <div>{`Loading...`}</div>,
}));

jest.mock('./Advanced/AdvancedPanel', () => ({
  __esModule: true,
  default: () => <div>{`Advanced Panel`}</div>,
}));

jest.mock('./Automations', () => ({
  __esModule: true,
  default: (props: unknown) => {
    mockAutomationsProps = props;
    return <div data-testid="agent-automations" />;
  },
}));

jest.mock('./Channels', () => ({
  __esModule: true,
  default: (props: unknown) => {
    mockChannelsProps = props;
    return <div data-testid="channel-controls" />;
  },
}));
jest.mock('./AgentConfig', () => ({
  __esModule: true,
  default: (props: {
    instructionsPromptStatus?: InstructionsPromptStatus;
    channels?: React.ReactNode;
  }) => {
    mockAgentConfigStatus = props.instructionsPromptStatus;
    return (
      <div>
        {`Agent Config - ${props.instructionsPromptStatus ?? 'ready'}`}
        {props.channels}
      </div>
    );
  },
}));

jest.mock('./Page/Form', () => ({
  __esModule: true,
  default: (props: {
    instructionsPromptStatus?: InstructionsPromptStatus;
    channels?: React.ReactNode;
    automations?: React.ReactNode;
    history?: boolean;
    modelPanel: React.ReactNode;
    modelError?: React.ReactNode;
  }) => (
    <div>
      {`Agent Config - ${props.instructionsPromptStatus ?? 'ready'}`}
      {props.channels}
      {props.automations}
      {props.history && <button type="button">{`History`}</button>}
      {props.modelError}
      {mockAgentPanelContext.activePanel === 'model' && props.modelPanel}
    </div>
  ),
}));

jest.mock('./AgentSelect', () => ({
  __esModule: true,
  default: (props: { agentQuery: { data?: Agent } }) => {
    mockAgentSelectAgentQueryData = props.agentQuery?.data;
    return <div>{`Agent Select`}</div>;
  },
}));

jest.mock('./ModelPanel', () => {
  const { ErrorCard } = jest.requireActual('@librechat/client');
  const { retryAction } = jest.requireActual('~/hooks/useLoadFailure');
  return {
    __esModule: true,
    default: (
      props: Pick<
        AgentModelPanelProps,
        'providers' | 'modelsError' | 'modelsReady' | 'modelFailure'
      >,
    ) => {
      mockModelPanelProps = props;
      return (
        <div>
          {`Model Panel`}
          {props.modelFailure != null && (
            <ErrorCard
              message="com_error_models_not_loaded"
              manualRetryFailed={props.modelFailure.manualRetryFailed}
              action={retryAction(props.modelFailure, 'com_ui_retry')}
            />
          )}
        </div>
      );
    },
  };
});

// Mock AgentFooter to provide a save button
let mockFooterProps: { save?: string; onStartChat?: () => void } | null = null;
jest.mock('./AgentFooter', () => ({
  __esModule: true,
  default: (props: { save?: string; onStartChat?: () => void }) => {
    mockFooterProps = props;
    return (
      <button type="submit" data-testid="save-agent-button">
        {`Save Agent`}
      </button>
    );
  },
}));

/** The page branch only. */
jest.mock('~/components/Workspace/Page/Section', () => ({
  Section: ({ title, children }: { title: string; children: React.ReactNode }) => (
    <section aria-label={title}>
      <h2>{title}</h2>
      {children}
    </section>
  ),
}));
let mockLeave: (leave: () => void, cancel: () => void) => void;
jest.mock('./Page/Back', () => ({
  __esModule: true,
  default: ({ onSaveAndLeave }: { onSaveAndLeave: typeof mockLeave }) => {
    mockLeave = onSaveAndLeave;
    return <div data-testid="agent-back" />;
  },
}));
jest.mock('./Page/Leaving', () => ({
  __esModule: true,
  default: () => null,
}));

// Mock react-hook-form to capture form submission
let mockFormSubmitHandler: (() => void) | null = null;
let capturedFormMethods: UseFormReturn<AgentForm> | null = null;

jest.mock('react-hook-form', () => {
  const actual = jest.requireActual('react-hook-form') as any;
  return {
    ...actual,
    useForm: () => {
      const methods = actual.useForm({
        defaultValues: {
          id: 'agent-123',
          name: 'Test Agent',
          description: 'Test description',
          model: 'gpt-4',
          provider: 'openai',
          tools: [],
          execute_code: false,
          file_search: false,
          web_search: false,
          ...mockFormDefaults,
        },
      });

      capturedFormMethods = methods;

      return {
        ...methods,
        handleSubmit: (onSubmit: any) => (e?: any) => {
          e?.preventDefault?.();
          return new Promise<void>((resolve) => {
            mockFormSubmitHandler = () => resolve(onSubmit(methods.getValues()));
          });
        },
      };
    },
    FormProvider: ({ children }: any) => children,
  };
});

// Import after mocks
import {
  Providers,
  MemoryAccess,
  SkillsScope,
  dataService,
  PermissionBits,
  PermissionTypes,
  InstructionsPromptErrorCode,
} from 'librechat-data-provider';
import { useGetAgentByIdQuery, useGetExpandedAgentByIdQuery } from '~/data-provider';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import AgentPanel from './AgentPanel';

// Mock useGetAgentByIdQuery
jest.mock('~/data-provider', () => {
  const actual = jest.requireActual('~/data-provider') as any;
  return {
    ...actual,
    useGetAgentByIdQuery: jest.fn(),
    useGetExpandedAgentByIdQuery: jest.fn(),
    useUpdateAgentMutation: actual.useUpdateAgentMutation,
  };
});

// Test wrapper with QueryClient
const createWrapper = () => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  // The panel renders inside the app's router: its Events section links to Automations.
  return ({ children }: { children: React.ReactNode }) => (
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </MemoryRouter>
  );
};

// Test helpers
const setupMocks = () => {
  const mockUseGetAgentByIdQuery = useGetAgentByIdQuery as jest.MockedFunction<
    typeof useGetAgentByIdQuery
  >;
  const mockUpdateAgent = dataService.updateAgent as jest.MockedFunction<
    typeof dataService.updateAgent
  >;

  return { mockUseGetAgentByIdQuery, mockUpdateAgent };
};

const mockAgentQuery = (
  mockUseGetAgentByIdQuery: jest.MockedFunction<typeof useGetAgentByIdQuery>,
  agent: Partial<Agent>,
) => {
  const data = {
    id: 'agent-123',
    author: 'user-123',
    /** Matches `createMockAgent`, so a field the submission carries but never edits
     *  compares equal across the update rather than reading as a change. */
    provider: 'openai',
    model: 'gpt-4',
    ...agent,
  } as Agent;

  mockUseGetAgentByIdQuery.mockReturnValue({ data, isInitialLoading: false } as any);
  /** The panel resolves to the expanded query once it has data, and only that projection
   *  carries every field the submission compares against. */
  (
    useGetExpandedAgentByIdQuery as jest.MockedFunction<typeof useGetExpandedAgentByIdQuery>
  ).mockReturnValue({ data, isInitialLoading: false } as any);
};

const createMockAgent = (overrides: Partial<Agent> = {}): Agent =>
  ({
    id: 'agent-123',
    provider: 'openai',
    model: 'gpt-4',
    ...overrides,
  }) as Agent;

const renderAndSubmitForm = async () => {
  const Wrapper = createWrapper();
  const { container, rerender } = render(<AgentPanel />, { wrapper: Wrapper });

  const form = container.querySelector('form');
  expect(form).toBeTruthy();

  fireEvent.submit(form!);

  if (mockFormSubmitHandler) {
    mockFormSubmitHandler();
  }

  return { container, rerender, form };
};

describe('AgentPanel - Update Agent Toast Messages', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockShowToast = jest.fn();
    mockFormSubmitHandler = null;
    capturedFormMethods = null;
    mockModelPanelProps = null;
    mockAgentConfigStatus = undefined;
    mockAgentSelectAgentQueryData = undefined;
    mockUserRole = 'USER';
    mockHasPermission = true;
    mockPermissionBits = undefined;
    mockRolePermissions = {};
    mockChannelsProps = undefined;
    mockPersonalApprovalModesEnabled = true;
    jest.mocked(dataService.resetToolApprovalGrants).mockResolvedValue({ reset: true });
    mockFormDefaults = {};
    mockModelsQuery = createModelsQuery({ openai: ['gpt-4'] });
    mockAgentPanelContext = {
      activePanel: 'builder',
      agentsConfig: { allowedProviders: [], channels: undefined },
      setActivePanel: jest.fn(),
      endpointsConfig: { openai: {} },
      setCurrentAgentId: jest.fn(),
      agent_id: 'agent-123',
      revealChat: jest.fn(),
    };
    localStorage.clear();
  });

  describe('AgentPanel', () => {
    it.each([
      [PermissionBits.SHARE, true, true],
      [PermissionBits.SHARE, false, true],
      [PermissionBits.SHARE, true, false],
      [PermissionBits.VIEW, true, true],
    ] as const)(
      'keeps personal consent independent from channels and editing: bits=%s enabled=%s remote=%s',
      async (bits, channelsEnabled, remote) => {
        const { mockUseGetAgentByIdQuery } = setupMocks();
        mockAgentQuery(mockUseGetAgentByIdQuery, { author: 'other-user' });
        mockPermissionBits = bits;
        mockRolePermissions = { [PermissionTypes.REMOTE_AGENTS]: remote };
        mockAgentPanelContext = {
          ...mockAgentPanelContext,
          agentsConfig: { allowedProviders: [], channels: { enabled: channelsEnabled } },
        };
        const user = userEvent.setup();
        const mounted = render(<AgentPanel />, { wrapper: createWrapper() });
        const managesChannels = bits === PermissionBits.SHARE && channelsEnabled && remote;
        await waitFor(() =>
          expect(Boolean(mounted.queryByTestId('channel-controls'))).toBe(managesChannels),
        );
        expect(mounted.queryByTestId('save-agent-button')).not.toBeInTheDocument();
        expect(mockAgentConfigStatus).toBeUndefined();
        const reset = await mounted.findByRole('button', { name: 'com_ui_tool_approval_reset' });
        expect(reset).toBeEnabled();
        expect(Boolean(mounted.queryByText('com_agents_not_available'))).toBe(!managesChannels);
        await user.click(reset);
        await user.click(mounted.getByRole('menuitem', { name: 'com_ui_tool_approval_reset' }));
        await waitFor(() =>
          expect(dataService.resetToolApprovalGrants).toHaveBeenCalledWith({
            agentId: 'agent-123',
          }),
        );
      },
    );

    it.each([
      ['USER', PermissionBits.EDIT | PermissionBits.SHARE, true, true, true],
      ['USER', PermissionBits.EDIT, true, true, false],
      ['USER', PermissionBits.SHARE, true, true, true],
      ['ADMIN', 0, true, true, true],
      ['ADMIN', 0, false, true, false],
      ['USER', PermissionBits.EDIT | PermissionBits.SHARE, true, false, false],
    ] as const)(
      'matches channel management role/ACL visibility: %s bits=%s',
      async (role, bits, remote, agents, visible) => {
        const { mockUseGetAgentByIdQuery } = setupMocks();
        mockAgentQuery(mockUseGetAgentByIdQuery, {});
        mockUserRole = role;
        mockPermissionBits = bits;
        mockRolePermissions = {
          [PermissionTypes.REMOTE_AGENTS]: remote,
          [PermissionTypes.AGENTS]: agents,
        };
        mockAgentPanelContext = {
          ...mockAgentPanelContext,
          agentsConfig: { allowedProviders: [], channels: { enabled: true } },
        };
        const Wrapper = createWrapper();
        const mounted = render(<AgentPanel />, { wrapper: Wrapper });
        await waitFor(() =>
          expect(Boolean(mounted.queryByTestId('channel-controls'))).toBe(visible),
        );
        if (visible)
          expect(mockChannelsProps).toEqual({
            discord: false,
            agentId: 'agent-123',
            userId: 'user-123',
            tenantId: undefined,
            isAdmin: mockUserRole === 'ADMIN',
          });
      },
    );

    it('places Channels inside the builder, with the other sections, for an editor', async () => {
      const { mockUseGetAgentByIdQuery } = setupMocks();
      mockAgentQuery(mockUseGetAgentByIdQuery, {});
      mockUserRole = 'ADMIN';
      mockPermissionBits = 0;
      mockRolePermissions = {
        [PermissionTypes.REMOTE_AGENTS]: true,
        [PermissionTypes.AGENTS]: true,
      };
      mockAgentPanelContext = {
        ...mockAgentPanelContext,
        agentsConfig: { allowedProviders: [], channels: { enabled: true } },
      };
      const mounted = render(<AgentPanel />, { wrapper: createWrapper() });

      const channels = await mounted.findByTestId('channel-controls');
      expect(channels.parentElement).toHaveTextContent('Agent Config');
    });

    it('restores saved defaults from the current model catalogue', async () => {
      const { mockUseGetAgentByIdQuery } = setupMocks();
      mockAgentQuery(mockUseGetAgentByIdQuery, {});
      mockAgentPanelContext = {
        ...mockAgentPanelContext,
        endpointsConfig: { custom: {} },
        agent_id: undefined,
      };
      mockModelsQuery = createModelsQuery({ custom: ['cached-model'] }, { isFetching: true });
      localStorage.setItem('lastAgentProvider', 'custom');
      localStorage.setItem('lastAgentModel', 'current-model');

      const Wrapper = createWrapper();
      const { rerender } = render(<AgentPanel />, { wrapper: Wrapper });

      mockModelsQuery = createModelsQuery({ custom: ['current-model'] });
      rerender(<AgentPanel />);

      await waitFor(() => {
        expect(capturedFormMethods?.getValues('provider')).toEqual({
          value: 'custom',
          label: 'custom',
        });
        expect(capturedFormMethods?.getValues('model')).toBe('current-model');
      });
    });

    it('clears unavailable saved defaults', async () => {
      const { mockUseGetAgentByIdQuery } = setupMocks();
      mockAgentQuery(mockUseGetAgentByIdQuery, {});
      mockAgentPanelContext = {
        ...mockAgentPanelContext,
        endpointsConfig: { custom: {} },
        agent_id: undefined,
      };
      mockModelsQuery = createModelsQuery({ custom: ['current-model'] });
      localStorage.setItem('lastAgentProvider', 'custom');
      localStorage.setItem('lastAgentModel', 'removed-model');

      const Wrapper = createWrapper();
      render(<AgentPanel />, { wrapper: Wrapper });

      await waitFor(() => {
        expect(capturedFormMethods?.getValues('provider')).toEqual({
          value: 'custom',
          label: 'custom',
        });
        expect(capturedFormMethods?.getValues('model')).toBe('');
      });
      expect(localStorage.getItem('lastAgentModel')).toBeNull();
    });

    it('preselects the sole allowed provider and its first model on a new agent', async () => {
      const { mockUseGetAgentByIdQuery } = setupMocks();
      mockAgentQuery(mockUseGetAgentByIdQuery, {});
      (dataService.createAgent as jest.Mock).mockResolvedValue(createMockAgent());
      mockFormDefaults = { id: '', name: 'Solo Agent', provider: '', model: '' };
      mockAgentPanelContext = {
        ...mockAgentPanelContext,
        endpointsConfig: { custom: {}, other: {} },
        agentsConfig: { allowedProviders: ['custom'] },
        agent_id: undefined,
      };
      mockModelsQuery = createModelsQuery({ custom: ['first-model', 'second-model'] });

      const { container } = render(<AgentPanel />, { wrapper: createWrapper() });

      await waitFor(() => {
        expect(capturedFormMethods?.getValues('provider')).toEqual({
          value: 'custom',
          label: 'custom',
        });
        expect(capturedFormMethods?.getValues('model')).toBe('first-model');
      });
      expect(capturedFormMethods?.formState.dirtyFields.provider).toBeUndefined();
      expect(capturedFormMethods?.formState.dirtyFields.model).toBeUndefined();

      fireEvent.submit(container.querySelector('form')!);
      await act(async () => {
        mockFormSubmitHandler?.();
      });

      await waitFor(() =>
        expect(dataService.createAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'Solo Agent',
            provider: 'custom',
            model: 'first-model',
          }),
        ),
      );
    });

    it('leaves provider and model unselected when multiple providers are allowed', async () => {
      const { mockUseGetAgentByIdQuery } = setupMocks();
      mockAgentQuery(mockUseGetAgentByIdQuery, {});
      mockFormDefaults = { id: '', name: 'Multi Agent', provider: '', model: '' };
      mockAgentPanelContext = {
        ...mockAgentPanelContext,
        endpointsConfig: { custom: {}, other: {} },
        agentsConfig: { allowedProviders: ['custom', 'other'] },
        agent_id: undefined,
      };
      mockModelsQuery = createModelsQuery({
        custom: ['first-model'],
        other: ['other-model'],
      });

      render(<AgentPanel />, { wrapper: createWrapper() });

      await waitFor(() => {
        expect(capturedFormMethods?.getValues('provider')).toBe('');
        expect(capturedFormMethods?.getValues('model')).toBe('');
      });
    });

    it('withholds the seeded catalogue until the mounted fetch resolves', async () => {
      const { mockUseGetAgentByIdQuery } = setupMocks();
      mockAgentQuery(mockUseGetAgentByIdQuery, {});
      mockAgentPanelContext = { ...mockAgentPanelContext, activePanel: 'model' };
      mockModelsQuery = createModelsQuery(
        { openai: ['seeded-fallback-model'] },
        { isFetchedAfterMount: false, isFetching: true },
      );

      const Wrapper = createWrapper();
      render(<AgentPanel />, { wrapper: Wrapper });

      await waitFor(() => expect(mockModelPanelProps).not.toBeNull());
      expect(mockModelPanelProps?.modelsReady).toBe(false);
      expect(mockModelPanelProps?.modelsError).toBe(false);
    });

    it('withholds the seeded catalogue when the models request fails', async () => {
      const { mockUseGetAgentByIdQuery } = setupMocks();
      mockAgentQuery(mockUseGetAgentByIdQuery, {});
      mockAgentPanelContext = { ...mockAgentPanelContext, activePanel: 'model' };
      mockModelsQuery = createModelsQuery(
        { openai: ['seeded-fallback-model'] },
        { isSuccess: false, isError: true },
      );

      const Wrapper = createWrapper();
      render(<AgentPanel />, { wrapper: Wrapper });

      await waitFor(() => expect(mockModelPanelProps).not.toBeNull());
      expect(mockModelPanelProps?.modelsError).toBe(true);
    });

    it('eagerly requests only eligible builder endpoints', () => {
      const { mockUseGetAgentByIdQuery } = setupMocks();
      mockAgentQuery(mockUseGetAgentByIdQuery, {});
      mockAgentPanelContext = {
        ...mockAgentPanelContext,
        endpointsConfig: {
          openAI: {},
          anthropic: {},
          agents: {},
          blocked: {},
        },
        agentsConfig: {
          allowedProviders: ['openAI', 'anthropic', 'agents'],
        },
      };
      render(<AgentPanel />, { wrapper: createWrapper() });

      expect(mockUseModelCatalog).toHaveBeenLastCalledWith(
        { refetchOnMount: 'always' },
        { eager: true, endpoints: ['openAI', 'anthropic'] },
      );
    });

    it('keeps healthy provider models usable and retries only the failed provider', async () => {
      const { mockUseGetAgentByIdQuery } = setupMocks();
      mockAgentQuery(mockUseGetAgentByIdQuery, {});
      mockAgentPanelContext = {
        ...mockAgentPanelContext,
        activePanel: 'model',
        endpointsConfig: { openai: {}, anthropic: {} },
      };
      mockModelsQuery = createModelsQuery({ openai: ['gpt-4'], anthropic: ['stale-claude'] });
      mockModelsQuery.endpointQueries.anthropic = createEndpointQuery({
        isSuccess: false,
        isError: true,
      });
      render(<AgentPanel />, { wrapper: createWrapper() });

      /* Both providers stay on offer: the selector on the model page lists what an agent
         may run on, and a provider whose catalogue failed can still be retried there. */
      expect(mockModelPanelProps).toEqual(
        expect.objectContaining({
          providers: [
            expect.objectContaining({ value: 'openai' }),
            expect.objectContaining({ value: 'anthropic' }),
          ],
          modelsReady: true,
          modelsError: false,
        }),
      );
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
      expect(mockModelsQuery.endpointQueries.anthropic.refetch).toHaveBeenCalledTimes(1);
      expect(mockModelsQuery.endpointQueries.openai.refetch).not.toHaveBeenCalled();
    });

    it('keeps the model error visible while retrying, shows refresh hint only after manual failure, and recovers on success', async () => {
      jest.useFakeTimers();
      try {
        const { mockUseGetAgentByIdQuery } = setupMocks();
        mockAgentQuery(mockUseGetAgentByIdQuery, {});
        mockAgentPanelContext = {
          ...mockAgentPanelContext,
          activePanel: 'model',
          endpointsConfig: { anthropic: {} },
        };
        let resolveRetry: ((value: unknown) => void) | undefined;
        const refetch = jest.fn(
          () =>
            new Promise((resolve) => {
              resolveRetry = resolve;
            }),
        );
        mockModelsQuery = createModelsQuery({});
        mockModelsQuery.endpointQueries.anthropic = createEndpointQuery({
          isSuccess: false,
          isError: true,
          error: { isAxiosError: true, response: { status: 503 } },
          refetch,
        });

        const Wrapper = createWrapper();
        const { rerender } = render(<AgentPanel />, { wrapper: Wrapper });

        expect(screen.getByRole('alert')).toHaveTextContent('com_error_models_not_loaded');
        expect(screen.getByRole('alert')).not.toHaveTextContent(en.com_ui_retry_refresh_hint);

        // Start manual retry while data-less React Query drops isError during refetch.
        const retryButton = screen.getByRole('button', { name: 'com_ui_retry' });
        fireEvent.click(retryButton);
        mockModelsQuery = createModelsQuery({});
        mockModelsQuery.endpointQueries.anthropic = createEndpointQuery({
          isSuccess: false,
          isError: false,
          isFetching: true,
          refetch,
        });
        rerender(<AgentPanel />);

        expect(screen.getByRole('alert')).toHaveTextContent('com_error_models_not_loaded');
        const busyButton = screen.getByRole('button', { name: en.com_agents_error_retrying });
        expect(busyButton).toHaveAttribute('aria-busy', 'true');
        fireEvent.click(busyButton);
        expect(refetch).toHaveBeenCalledTimes(1);

        // Manual retry fails: refresh hint now appears after the hold releases.
        mockModelsQuery = createModelsQuery({});
        mockModelsQuery.endpointQueries.anthropic = createEndpointQuery({
          isSuccess: false,
          isError: true,
          isFetching: false,
          error: { isAxiosError: true, response: { status: 503 } },
          refetch,
        });
        await act(async () => {
          resolveRetry?.({
            isError: true,
            isSuccess: false,
            error: { isAxiosError: true, response: { status: 503 } },
          });
        });
        act(() => {
          jest.advanceTimersByTime(HOLD);
        });
        rerender(<AgentPanel />);

        expect(screen.getByRole('alert')).toHaveTextContent(en.com_ui_retry_refresh_hint);

        // Subsequent manual retry succeeds: error clears and hint resets.
        fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
        expect(refetch).toHaveBeenCalledTimes(2);
        mockModelsQuery = createModelsQuery({ anthropic: ['claude-sonnet'] });
        mockModelsQuery.endpointQueries.anthropic = createEndpointQuery({
          isSuccess: true,
          isError: false,
          isFetching: false,
          refetch,
        });
        await act(async () => {
          resolveRetry?.({ isError: false, isSuccess: true });
        });
        rerender(<AgentPanel />);

        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      } finally {
        jest.useRealTimers();
      }
    });

    it.each([403, 404])('offers no Retry for HTTP %i model catalog failures', (status) => {
      const { mockUseGetAgentByIdQuery } = setupMocks();
      mockAgentQuery(mockUseGetAgentByIdQuery, {});
      mockAgentPanelContext = {
        ...mockAgentPanelContext,
        activePanel: 'model',
        endpointsConfig: { anthropic: {} },
      };
      mockModelsQuery = createModelsQuery({});
      mockModelsQuery.endpointQueries.anthropic = createEndpointQuery({
        isSuccess: false,
        isError: true,
        error: { isAxiosError: true, response: { status } },
      });

      render(<AgentPanel />, { wrapper: createWrapper() });

      expect(screen.getByRole('alert')).toHaveTextContent('com_error_models_not_loaded');
      expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
    });

    it.each([
      ['pending', { isFetchedAfterMount: false, isSuccess: false, isFetching: true }],
      ['failed', { isSuccess: false, isError: true }],
      ['refreshing', { isFetching: true }],
    ])('preserves chosen and remembered models while their provider is %s', (_state, status) => {
      const { mockUseGetAgentByIdQuery } = setupMocks();
      mockAgentQuery(mockUseGetAgentByIdQuery, {});
      mockAgentPanelContext = {
        ...mockAgentPanelContext,
        agent_id: undefined,
        activePanel: 'model',
        endpointsConfig: { openai: {}, anthropic: {} },
      };
      mockFormDefaults = { id: '', provider: 'anthropic', model: 'chosen-claude' };
      mockModelsQuery = createModelsQuery({ openai: ['gpt-4'], anthropic: ['stale-claude'] });
      mockModelsQuery.endpointQueries.anthropic = createEndpointQuery(status);
      localStorage.setItem('lastAgentProvider', 'anthropic');
      localStorage.setItem('lastAgentModel', 'remembered-claude');
      const { rerender } = render(<AgentPanel />, { wrapper: createWrapper() });
      rerender(<AgentPanel />);

      expect(capturedFormMethods?.getValues('provider')).toBe('anthropic');
      expect(capturedFormMethods?.getValues('model')).toBe('chosen-claude');
      expect(localStorage.getItem('lastAgentProvider')).toBe('anthropic');
      expect(localStorage.getItem('lastAgentModel')).toBe('remembered-claude');
      expect(mockModelPanelProps?.modelsReady).toBe(false);
      expect(mockModelPanelProps?.modelsError).toBe(_state === 'failed');
    });

    it('does not replace a pending chosen model with healthy remembered defaults', () => {
      const { mockUseGetAgentByIdQuery } = setupMocks();
      mockAgentQuery(mockUseGetAgentByIdQuery, {});
      mockAgentPanelContext = {
        ...mockAgentPanelContext,
        agent_id: undefined,
        endpointsConfig: { openai: {}, anthropic: {} },
      };
      mockFormDefaults = { id: '', provider: 'anthropic', model: 'chosen-claude' };
      mockModelsQuery = createModelsQuery({ openai: ['gpt-4'] });
      mockModelsQuery.endpointQueries.anthropic = createEndpointQuery({
        isFetchedAfterMount: false,
        isSuccess: false,
        isFetching: true,
      });
      localStorage.setItem('lastAgentProvider', 'openai');
      localStorage.setItem('lastAgentModel', 'gpt-4');
      render(<AgentPanel />, { wrapper: createWrapper() });

      expect(capturedFormMethods?.getValues('provider')).toBe('anthropic');
      expect(capturedFormMethods?.getValues('model')).toBe('chosen-claude');
    });

    it('offers a retry when the basic agent request fails before hydration', async () => {
      const { mockUseGetAgentByIdQuery } = setupMocks();
      mockFormDefaults = { id: '' };
      const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const query = {
        queryKey: ['agent', 'agent-123'],
        queryFn: async (): Promise<Agent> => {
          throw new Error('Agent unavailable');
        },
      };
      await expect(cache.fetchQuery(query)).rejects.toThrow('Agent unavailable');
      const result = new QueryObserver(cache, query).getCurrentResult();
      const refetch = jest.fn().mockResolvedValue(result);
      mockUseGetAgentByIdQuery.mockReturnValue({ ...result, refetch });

      render(<AgentPanel />, { wrapper: createWrapper() });

      expect(await screen.findByRole('alert')).toBeInTheDocument();
      expect(screen.queryByText('Loading...')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Retry agent load' }));
      expect(refetch).toHaveBeenCalledTimes(1);
      cache.clear();
    });

    it('keeps instructions controls loading for an admin without ACL EDIT until the expanded agent arrives', async () => {
      const { mockUseGetAgentByIdQuery } = setupMocks();
      mockUserRole = 'ADMIN';
      mockHasPermission = false;

      mockUseGetAgentByIdQuery.mockReturnValue({
        data: createMockAgent(),
        isInitialLoading: false,
      } as any);
      const mockUseGetExpandedAgentByIdQuery = useGetExpandedAgentByIdQuery as jest.MockedFunction<
        typeof useGetExpandedAgentByIdQuery
      >;
      mockUseGetExpandedAgentByIdQuery.mockReturnValue({
        data: undefined,
        isError: false,
        refetch: jest.fn(),
      } as any);

      const Wrapper = createWrapper();
      const { rerender } = render(<AgentPanel />, { wrapper: Wrapper });

      await waitFor(() => expect(mockAgentConfigStatus).toBe('loading'));

      const link = {
        source: 'native' as const,
        groupId: '507f1f77bcf86cd799439011',
        selection: { type: 'production' as const },
      };
      mockUseGetExpandedAgentByIdQuery.mockReturnValue({
        data: createMockAgent({ instructionsPrompt: link }),
        isError: false,
        refetch: jest.fn(),
      } as any);
      rerender(<AgentPanel />);

      await waitFor(() => expect(mockAgentConfigStatus).toBe('ready'));
      expect(mockAgentSelectAgentQueryData?.instructionsPrompt).toEqual(link);
    });

    it("preserves an existing agent's configured model", async () => {
      const { mockUseGetAgentByIdQuery } = setupMocks();
      mockAgentQuery(mockUseGetAgentByIdQuery, {});
      mockAgentPanelContext = {
        ...mockAgentPanelContext,
        endpointsConfig: { bedrock: {} },
      };
      mockModelsQuery = createModelsQuery({ bedrock: ['current-model'] });

      const Wrapper = createWrapper();
      render(<AgentPanel />, { wrapper: Wrapper });

      await waitFor(() => {
        expect(capturedFormMethods?.getValues('provider')).toBe('openai');
        expect(capturedFormMethods?.getValues('model')).toBe('gpt-4');
      });
    });

    it('should show "no changes" toast when version does not change', async () => {
      const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();

      // Mock the agent query with version 2
      mockAgentQuery(mockUseGetAgentByIdQuery, {
        name: 'Test Agent',
        version: 2,
      });

      // Mock network response - same version
      mockUpdateAgent.mockResolvedValue(createMockAgent({ name: 'Test Agent', version: 2 }));

      await renderAndSubmitForm();

      // Wait for the toast to be shown
      await waitFor(() => {
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_ui_no_changes',
          status: 'info',
        });
      });
    });

    it('forgets a cleared step limit in the saved option before another edit', async () => {
      const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();
      const saved = createMockAgent({ name: 'Garden', version: 3 });
      const previous = {
        ...saved,
        recursion_limit: 27,
        code_environment_id: 'old',
        git_identity: { name: 'Sam', email: 'sam@example.test' },
        version: 2,
      };
      mockAgentQuery(mockUseGetAgentByIdQuery, previous);
      mockFormDefaults = {
        agent: { ...previous, label: 'Garden', value: previous.id },
        recursion_limit: 27,
      };
      mockUpdateAgent.mockResolvedValue(saved);
      const { container } = render(<AgentPanel />, { wrapper: createWrapper() });
      await act(async () => {
        await capturedFormMethods!.register('recursion_limit').onChange({
          target: { name: 'recursion_limit', value: null },
        });
      });
      fireEvent.submit(container.querySelector('form')!);
      mockFormSubmitHandler?.();
      await waitFor(() => expect(capturedFormMethods!.getValues('agent')?.version).toBe(3));
      expect(mockUpdateAgent.mock.calls[0][0].data.recursion_limit).toBeNull();
      for (const field of ['recursion_limit', 'git_identity', 'code_environment_id']) {
        expect(capturedFormMethods!.getValues('agent')).not.toHaveProperty(field);
      }
    });

    it('should show "update success" toast when an edited agent reuses the same version', async () => {
      const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();

      mockAgentQuery(mockUseGetAgentByIdQuery, {
        name: 'Test Agent',
        version: 2,
      });

      /** An update whose result matches the newest version is written without recording a
       *  version entry, so the count comes back unchanged even though the edit was saved. */
      mockUpdateAgent.mockResolvedValue(createMockAgent({ name: 'Renamed Agent', version: 2 }));

      const Wrapper = createWrapper();
      const { container } = render(<AgentPanel />, { wrapper: Wrapper });

      act(() => {
        capturedFormMethods!.setValue('name', 'Renamed Agent', { shouldDirty: true });
      });

      fireEvent.submit(container.querySelector('form')!);
      mockFormSubmitHandler?.();

      await waitFor(() => {
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_agents_update_success_name',
          status: undefined,
        });
      });
      expect(mockShowToast).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: 'com_ui_no_changes' }),
      );
    });

    it('should show "update success" toast when an avatar reset reuses the same version', async () => {
      const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();

      mockAgentQuery(mockUseGetAgentByIdQuery, {
        name: 'Test Agent',
        version: 2,
        avatar: { filepath: '/images/agent-123/avatar.png', source: 'local' },
      });

      /** A reset rides the update payload as `avatar: null`, and clearing an avatar the
       *  newest version never recorded reads as a duplicate, so the count comes back
       *  unchanged even though the avatar was deleted. */
      mockUpdateAgent.mockResolvedValue(
        createMockAgent({ name: 'Test Agent', version: 2, avatar: null }),
      );

      const Wrapper = createWrapper();
      const { container } = render(<AgentPanel />, { wrapper: Wrapper });

      act(() => {
        capturedFormMethods!.setValue('avatar_action', 'reset', { shouldDirty: true });
      });

      fireEvent.submit(container.querySelector('form')!);
      mockFormSubmitHandler?.();

      await waitFor(() => {
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_agents_update_success_name',
          status: undefined,
        });
      });
      expect(mockShowToast).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: 'com_ui_no_changes' }),
      );
    });

    it('should show "no changes" toast when the server drops the submitted edit', async () => {
      const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();

      mockAgentQuery(mockUseGetAgentByIdQuery, {
        name: 'Test Agent',
        version: 2,
        tools: ['keep'],
      });

      /** An MCP tool the user added can be stripped by authorization before the write, so
       *  a dirty submission is no promise that anything was persisted. */
      mockUpdateAgent.mockResolvedValue(
        createMockAgent({ name: 'Test Agent', version: 2, tools: ['keep'] }),
      );

      const Wrapper = createWrapper();
      const { container } = render(<AgentPanel />, { wrapper: Wrapper });

      act(() => {
        capturedFormMethods!.setValue('tools', ['keep', 'rejected_mcp_tool'], {
          shouldDirty: true,
        });
      });

      fireEvent.submit(container.querySelector('form')!);
      mockFormSubmitHandler?.();

      await waitFor(() => {
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_ui_no_changes',
          status: 'info',
        });
      });
    });

    it('should show "update success" toast when version changes', async () => {
      const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();

      // Mock the agent query with version 2
      mockAgentQuery(mockUseGetAgentByIdQuery, {
        name: 'Test Agent',
        version: 2,
      });

      // Mock network response - different version
      mockUpdateAgent.mockResolvedValue(createMockAgent({ name: 'Test Agent', version: 3 }));

      await renderAndSubmitForm();

      await waitFor(() => {
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_agents_update_success_name',
          status: undefined,
        });
      });
    });

    it('should show "update success" with default name when agent has no name', async () => {
      const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();

      // Mock the agent query without name
      mockAgentQuery(mockUseGetAgentByIdQuery, {
        version: 1,
      });

      // Mock network response - no name
      mockUpdateAgent.mockResolvedValue(createMockAgent({ version: 2 }));

      await renderAndSubmitForm();

      await waitFor(() => {
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_agents_update_success_name',
          status: undefined,
        });
      });
    });

    it('should show "update success" when agent query has no version (undefined)', async () => {
      const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();

      // Mock the agent query with no version data
      mockAgentQuery(mockUseGetAgentByIdQuery, {
        name: 'Test Agent',
        // No version property
      });

      mockUpdateAgent.mockResolvedValue(createMockAgent({ name: 'Test Agent', version: 1 }));

      await renderAndSubmitForm();

      await waitFor(() => {
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_agents_update_success_name',
          status: undefined,
        });
      });
    });

    it('holds the agent’s schedules and events in one Automations section', async () => {
      const { mockUseGetAgentByIdQuery } = setupMocks();
      // A viewer of the agent gets the section drawn on its own, outside the editor.
      mockAgentQuery(mockUseGetAgentByIdQuery, { author: 'other-user' });
      mockPermissionBits = PermissionBits.VIEW;
      mockRolePermissions = { [PermissionTypes.AGENT_EVENTS]: false };
      mockAgentPanelContext = {
        ...mockAgentPanelContext,
        startupConfig: { interface: { schedules: true } },
      } as typeof mockAgentPanelContext;
      render(<AgentPanel />, { wrapper: createWrapper() });
      expect(await screen.findByTestId('agent-automations')).toBeInTheDocument();
      expect(mockAutomationsProps).toMatchObject({
        agentId: 'agent-123',
        canSchedules: true,
        canEvents: false,
      });
    });

    it('shows no Automations section where neither schedules nor events can be used', async () => {
      const { mockUseGetAgentByIdQuery } = setupMocks();
      mockAgentQuery(mockUseGetAgentByIdQuery, {});
      mockRolePermissions = { [PermissionTypes.AGENT_EVENTS]: false };
      render(<AgentPanel />, { wrapper: createWrapper() });
      await screen.findByTestId('save-agent-button').catch(() => undefined);
      expect(screen.queryByTestId('agent-automations')).not.toBeInTheDocument();
    });

    describe('agent creation', () => {
      /** Creation runs off the form's own `id`, and a provider/model the user picked keeps the
       *  saved-defaults reconciliation from rewriting the pair before it reaches submission. */
      const renderAndSubmitNewAgent = async (provider = 'openai', model = 'gpt-4') => {
        const Wrapper = createWrapper();
        const { container } = render(<AgentPanel />, { wrapper: Wrapper });

        await act(async () => {
          capturedFormMethods?.setValue('provider', provider, { shouldDirty: true });
          capturedFormMethods?.setValue('model', model, { shouldDirty: true });
        });

        fireEvent.submit(container.querySelector('form')!);
        if (mockFormSubmitHandler) {
          await act(async () => {
            mockFormSubmitHandler!();
          });
        }
      };

      beforeEach(() => {
        mockFormDefaults = { id: '', provider: '', model: '' };
        mockAgentPanelContext = { ...mockAgentPanelContext, agent_id: undefined };
      });

      it('refuses to create an agent while the catalogue is unavailable', async () => {
        const { mockUseGetAgentByIdQuery } = setupMocks();
        mockAgentQuery(mockUseGetAgentByIdQuery, {});
        mockModelsQuery = createModelsQuery(
          { openai: ['gpt-4'] },
          { isSuccess: false, isError: true },
        );

        await renderAndSubmitNewAgent();

        expect(mockShowToast).toHaveBeenCalledWith(
          expect.objectContaining({ message: 'com_error_models_not_loaded' }),
        );
        expect(dataService.createAgent).not.toHaveBeenCalled();
      });

      it.each(['pending', 'missing', 'excluded'])(
        'refuses creation when the selected provider catalog is %s',
        async (state) => {
          const { mockUseGetAgentByIdQuery } = setupMocks();
          mockAgentQuery(mockUseGetAgentByIdQuery, {});
          mockModelsQuery = createModelsQuery({ openai: ['gpt-4'] });
          if (state === 'missing') {
            delete mockModelsQuery.endpointQueries.openai;
          } else if (state === 'pending') {
            mockModelsQuery.endpointQueries.openai = createEndpointQuery({
              isFetchedAfterMount: false,
              isSuccess: false,
              isFetching: true,
            });
          } else {
            mockAgentPanelContext = {
              ...mockAgentPanelContext,
              agentsConfig: { allowedProviders: ['anthropic'] },
            };
          }

          await renderAndSubmitNewAgent();

          expect(mockShowToast).toHaveBeenCalledWith(
            expect.objectContaining({ message: 'com_error_models_not_loaded' }),
          );
          expect(dataService.createAgent).not.toHaveBeenCalled();
        },
      );

      it('creates with a native provider alias while another provider has failed', async () => {
        const { mockUseGetAgentByIdQuery } = setupMocks();
        mockAgentQuery(mockUseGetAgentByIdQuery, {});
        (dataService.createAgent as jest.Mock).mockResolvedValue(createMockAgent());
        mockAgentPanelContext = {
          ...mockAgentPanelContext,
          endpointsConfig: { google: {}, anthropic: {} },
        };
        mockModelsQuery = createModelsQuery({ google: ['gemini'] });
        mockModelsQuery.endpointQueries.anthropic = createEndpointQuery({
          isSuccess: false,
          isError: true,
        });

        await renderAndSubmitNewAgent(Providers.VERTEXAI, 'gemini');

        await waitFor(() =>
          expect(dataService.createAgent).toHaveBeenCalledWith(
            expect.objectContaining({ model: 'gemini', provider: Providers.VERTEXAI }),
          ),
        );
      });

      it('refuses to create an agent with a model the catalogue no longer offers', async () => {
        const { mockUseGetAgentByIdQuery } = setupMocks();
        mockAgentQuery(mockUseGetAgentByIdQuery, {});
        mockModelsQuery = createModelsQuery({ openai: ['gpt-4o'] });

        await renderAndSubmitNewAgent();

        expect(mockShowToast).toHaveBeenCalledWith(
          expect.objectContaining({ message: 'com_error_model_not_found' }),
        );
        expect(dataService.createAgent).not.toHaveBeenCalled();
      });

      it('creates the agent when the catalogue offers the selected model', async () => {
        const { mockUseGetAgentByIdQuery } = setupMocks();
        mockAgentQuery(mockUseGetAgentByIdQuery, {});
        (dataService.createAgent as jest.Mock).mockResolvedValue(createMockAgent());
        mockModelsQuery = createModelsQuery({ openai: ['gpt-4'] });

        await renderAndSubmitNewAgent();

        await waitFor(() =>
          expect(dataService.createAgent).toHaveBeenCalledWith(
            expect.objectContaining({ model: 'gpt-4', provider: 'openai' }),
          ),
        );
      });

      it('surfaces server validation error detail and offending agent_ids on create failure', async () => {
        const { mockUseGetAgentByIdQuery } = setupMocks();
        mockAgentQuery(mockUseGetAgentByIdQuery, {});
        mockModelsQuery = createModelsQuery({ openai: ['gpt-4'] });
        (dataService.createAgent as jest.Mock).mockRejectedValue(
          Object.assign(new Error('Request failed with status code 400'), {
            isAxiosError: true,
            response: {
              status: 400,
              data: {
                error: 'One or more agents referenced in edges do not exist',
                agent_ids: ['agent_deleted_1'],
              },
            },
          }),
        );

        await renderAndSubmitNewAgent();

        await waitFor(() => {
          expect(mockShowToast).toHaveBeenCalledWith({
            message:
              'com_agents_create_error com_ui_error: One or more agents referenced in edges do not exist (agent_deleted_1)',
            status: 'error',
          });
        });
      });
    });

    it('should show error toast on update failure', async () => {
      const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();

      // Mock the agent query
      mockAgentQuery(mockUseGetAgentByIdQuery, {
        name: 'Test Agent',
        version: 1,
      });

      // Mock network error
      mockUpdateAgent.mockRejectedValue(new Error('Update failed'));

      await renderAndSubmitForm();

      await waitFor(() => {
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_agents_update_error com_ui_error: Update failed',
          status: 'error',
        });
      });
    });

    it('surfaces server validation error detail and offending agent_ids on update failure', async () => {
      const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();

      mockAgentQuery(mockUseGetAgentByIdQuery, {
        name: 'Test Agent',
        version: 1,
      });

      mockUpdateAgent.mockRejectedValue(
        Object.assign(new Error('Request failed with status code 400'), {
          isAxiosError: true,
          response: {
            status: 400,
            data: {
              error: 'One or more agents referenced in subagents do not exist',
              agent_ids: ['agent_missing_1', 'agent_missing_2'],
            },
          },
        }),
      );

      await renderAndSubmitForm();

      await waitFor(() => {
        expect(mockShowToast).toHaveBeenCalledWith({
          message:
            'com_agents_update_error com_ui_error: One or more agents referenced in subagents do not exist (agent_missing_1, agent_missing_2)',
          status: 'error',
        });
      });
    });

    it('prefers server message over machine error code on update failure', async () => {
      const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();

      mockAgentQuery(mockUseGetAgentByIdQuery, {
        name: 'Test Agent',
        version: 1,
      });

      mockUpdateAgent.mockRejectedValue({
        response: {
          status: 400,
          data: {
            error: 'content_filter_block',
            message: 'Submitted content contains a secret. Remove it and try again.',
          },
        },
      });

      await renderAndSubmitForm();

      await waitFor(() => {
        expect(mockShowToast).toHaveBeenCalledWith({
          message:
            'com_agents_update_error com_ui_error: Submitted content contains a secret. Remove it and try again.',
          status: 'error',
        });
      });
    });

    it('shows localized copy for body-parser 413 rejections on update failure', async () => {
      const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();

      mockAgentQuery(mockUseGetAgentByIdQuery, {
        name: 'Test Agent',
        version: 1,
      });

      mockUpdateAgent.mockRejectedValue({
        response: {
          status: 413,
          data: {
            code: 'request_too_large',
            message: 'Request body is too large',
          },
        },
      });

      await renderAndSubmitForm();

      await waitFor(() => {
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_error_request_too_large',
          status: 'error',
        });
      });
    });

    it('keeps localized instructions prompt error copy ahead of raw server detail', async () => {
      const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();

      mockAgentQuery(mockUseGetAgentByIdQuery, {
        name: 'Test Agent',
        version: 1,
      });

      mockUpdateAgent.mockRejectedValue(
        Object.assign(new Error('Request failed with status code 403'), {
          isAxiosError: true,
          response: {
            status: 403,
            data: {
              code: InstructionsPromptErrorCode.FORBIDDEN,
              error: 'Raw server error',
            },
          },
        }),
      );

      await renderAndSubmitForm();

      await waitFor(() => {
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_agents_instructions_prompt_error_forbidden',
          status: 'error',
        });
      });
    });

    describe('instructionsPromptChanged', () => {
      const link = {
        source: 'native' as const,
        groupId: 'group_1',
        selection: { type: 'production' as const },
      };

      it('omits instructionsPrompt from a later unrelated save after a prompt link was saved', async () => {
        /** `AgentSelect`'s post-save `reset(..., { keepDirtyValues: true })` can leave
         *  `dirtyFields.instructionsPrompt` true even once the field's value matches what
         *  was just persisted. This harness never calls that `reset` at all (`AgentSelect`
         *  is mocked out above), which reproduces the same end state by construction: once
         *  `setValue(..., { shouldDirty: true })` marks the field dirty, nothing clears it
         *  between the two submits below. A fix that still read `dirtyFields` here would
         *  resend the link on the second, unrelated save. */
        const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();

        mockAgentQuery(mockUseGetAgentByIdQuery, {
          name: 'Test Agent',
          version: 2,
          instructionsPrompt: null,
        });
        mockFormDefaults = { instructionsSource: 'inline', instructionsPrompt: null };

        mockUpdateAgent.mockResolvedValueOnce(
          createMockAgent({ name: 'Test Agent', version: 2, instructionsPrompt: link }),
        );

        const Wrapper = createWrapper();
        const { container } = render(<AgentPanel />, { wrapper: Wrapper });

        act(() => {
          capturedFormMethods!.setValue('instructionsSource', 'prompt', { shouldDirty: true });
          capturedFormMethods!.setValue('instructionsPrompt', link, { shouldDirty: true });
        });

        fireEvent.submit(container.querySelector('form')!);
        await act(async () => {
          mockFormSubmitHandler?.();
        });

        await waitFor(() => expect(mockUpdateAgent).toHaveBeenCalledTimes(1));
        expect(mockUpdateAgent.mock.calls[0][0].data).toHaveProperty('instructionsPrompt', link);

        /** Mirrors what the real cache write in `mutations.ts` produces after the save: the
         *  query the panel reads now reflects the link that was just persisted. The mock
         *  hook only returns this on its next call, which the `setValue` below triggers. */
        mockAgentQuery(mockUseGetAgentByIdQuery, {
          name: 'Test Agent',
          version: 2,
          instructionsPrompt: link,
        });

        mockUpdateAgent.mockResolvedValueOnce(
          createMockAgent({ name: 'Renamed Agent', version: 2, instructionsPrompt: link }),
        );

        act(() => {
          capturedFormMethods!.setValue('name', 'Renamed Agent', { shouldDirty: true });
        });

        fireEvent.submit(container.querySelector('form')!);
        await act(async () => {
          mockFormSubmitHandler?.();
        });

        await waitFor(() => expect(mockUpdateAgent).toHaveBeenCalledTimes(2));
        expect(mockUpdateAgent.mock.calls[1][0].data).not.toHaveProperty('instructionsPrompt');
      });

      it('applies a restored prompt after saving a different link in the same session', async () => {
        const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();
        mockAgentQuery(mockUseGetAgentByIdQuery, { instructionsPrompt: null });
        mockFormDefaults = { instructionsSource: 'inline', instructionsPrompt: null };
        mockUpdateAgent.mockResolvedValueOnce(createMockAgent({ instructionsPrompt: link }));
        const { container, rerender } = render(<AgentPanel />, { wrapper: createWrapper() });
        act(() => {
          capturedFormMethods!.register('instructionsSource');
          capturedFormMethods!.register('instructionsPrompt');
          capturedFormMethods!.setValue('instructionsSource', 'prompt', { shouldDirty: true });
          capturedFormMethods!.setValue('instructionsPrompt', link, { shouldDirty: true });
        });
        fireEvent.submit(container.querySelector('form')!);
        await act(async () => {
          mockFormSubmitHandler?.();
        });
        await waitFor(() => expect(mockShowToast).toHaveBeenCalled());
        const restored = { ...link, groupId: 'restored-group' };
        mockAgentQuery(mockUseGetAgentByIdQuery, { instructionsPrompt: restored });
        act(() => {
          capturedFormMethods!.reset(
            { ...capturedFormMethods!.getValues(), instructionsPrompt: restored },
            { keepDirtyValues: true },
          );
        });
        rerender(<AgentPanel />);
        expect(capturedFormMethods!.getValues('instructionsPrompt')).toEqual(restored);
        mockUpdateAgent.mockResolvedValueOnce(createMockAgent({ instructionsPrompt: restored }));
        act(() => {
          capturedFormMethods!.setValue('name', 'Renamed', { shouldDirty: true });
        });
        fireEvent.submit(container.querySelector('form')!);
        await act(async () => {
          mockFormSubmitHandler?.();
        });
        await waitFor(() => expect(mockUpdateAgent).toHaveBeenCalledTimes(2));
        expect(mockUpdateAgent.mock.calls[1][0].data).not.toHaveProperty('instructionsPrompt');
      });

      it('keeps prompt edits made while a save is in flight', async () => {
        const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();
        mockAgentQuery(mockUseGetAgentByIdQuery, { instructionsPrompt: null });
        mockFormDefaults = { instructionsSource: 'inline', instructionsPrompt: null };
        let finish!: (saved: Agent) => void;
        mockUpdateAgent.mockReturnValueOnce(
          new Promise<Agent>((resolve) => {
            finish = resolve;
          }),
        );
        const { container } = render(<AgentPanel />, { wrapper: createWrapper() });
        act(() => {
          capturedFormMethods!.register('instructionsSource');
          capturedFormMethods!.register('instructionsPrompt');
          capturedFormMethods!.setValue('instructionsSource', 'prompt', { shouldDirty: true });
          capturedFormMethods!.setValue('instructionsPrompt', link, { shouldDirty: true });
        });
        fireEvent.submit(container.querySelector('form')!);
        await act(async () => {
          mockFormSubmitHandler?.();
        });
        await waitFor(() => expect(mockUpdateAgent).toHaveBeenCalledTimes(1));
        const next = { ...link, groupId: 'newer-edit' };
        act(() => {
          capturedFormMethods!.setValue('instructionsPrompt', next, { shouldDirty: true });
        });
        await act(async () => {
          finish(createMockAgent({ instructionsPrompt: link }));
        });
        expect(capturedFormMethods!.getValues('instructionsPrompt')).toEqual(next);
        expect(capturedFormMethods!.getFieldState('instructionsPrompt').isDirty).toBe(true);
      });

      it('sends the link on create after "create new" follows a linked agent picking the same group', async () => {
        /** Regression for the ref that remembers the last-loaded link: it used to update
         *  only while `agentQuery.data` was truthy, so it stayed pinned to agent A's link
         *  after "create new" cleared the selection (`agentQuery.data` goes back to
         *  `undefined` and never becomes truthy again for "no agent"). Picking Prompt mode
         *  and the same group on the new agent then read as "unchanged" against the stale
         *  ref, and the create payload silently omitted the link. */
        const { mockUseGetAgentByIdQuery } = setupMocks();

        // Agent A is open, linked to group_1.
        mockAgentPanelContext = { ...mockAgentPanelContext, agent_id: 'agent-A' };
        mockAgentQuery(mockUseGetAgentByIdQuery, {
          id: 'agent-A',
          name: 'Agent A',
          version: 2,
          instructionsPrompt: link,
        });
        mockFormDefaults = {
          id: 'agent-A',
          instructionsSource: 'prompt',
          instructionsPrompt: link,
        };
        (dataService.createAgent as jest.Mock).mockResolvedValue(
          createMockAgent({ id: 'agent-new' }),
        );

        const Wrapper = createWrapper();
        const { container, rerender } = render(<AgentPanel />, { wrapper: Wrapper });

        // "Create new" resets both the values and their dirty-state baseline.
        fireEvent.click(screen.getByRole('button', { name: 'com_ui_create_new_agent' }));
        mockAgentPanelContext = { ...mockAgentPanelContext, agent_id: undefined };
        mockUseGetAgentByIdQuery.mockReturnValue({
          data: undefined,
          isInitialLoading: false,
        } as any);
        (
          useGetExpandedAgentByIdQuery as jest.MockedFunction<typeof useGetExpandedAgentByIdQuery>
        ).mockReturnValue({ data: undefined, isInitialLoading: false } as any);
        rerender(<AgentPanel />);

        // The user fills out the new agent, picking Prompt mode and group_1 again.
        act(() => {
          capturedFormMethods!.setValue('id', '', { shouldDirty: true });
          capturedFormMethods!.setValue('name', 'New Agent', { shouldDirty: true });
          capturedFormMethods!.setValue('provider', 'openai', { shouldDirty: true });
          capturedFormMethods!.setValue('model', 'gpt-4', { shouldDirty: true });
          capturedFormMethods!.setValue('instructionsSource', 'prompt', { shouldDirty: true });
          capturedFormMethods!.setValue('instructionsPrompt', link, { shouldDirty: true });
        });

        fireEvent.submit(container.querySelector('form')!);
        await act(async () => {
          mockFormSubmitHandler?.();
        });

        await waitFor(() => expect(dataService.createAgent).toHaveBeenCalledTimes(1));
        expect((dataService.createAgent as jest.Mock).mock.calls[0][0]).toHaveProperty(
          'instructionsPrompt',
          link,
        );
      });

      it('computes the changed flag against the newly selected agent when switching agents', async () => {
        const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();

        // Agent A is open, linked to group_1.
        mockAgentPanelContext = { ...mockAgentPanelContext, agent_id: 'agent-A' };
        mockAgentQuery(mockUseGetAgentByIdQuery, {
          id: 'agent-A',
          name: 'Agent A',
          version: 2,
          instructionsPrompt: link,
        });
        mockFormDefaults = {
          id: 'agent-A',
          instructionsSource: 'prompt',
          instructionsPrompt: link,
        };

        const Wrapper = createWrapper();
        const { container, rerender } = render(<AgentPanel />, { wrapper: Wrapper });

        // Switch to agent B, which has no link at all.
        mockAgentPanelContext = { ...mockAgentPanelContext, agent_id: 'agent-B' };
        mockAgentQuery(mockUseGetAgentByIdQuery, {
          id: 'agent-B',
          name: 'Agent B',
          version: 1,
          instructionsPrompt: null,
        });
        rerender(<AgentPanel />);

        // Mirrors what `AgentSelect`'s `resetAgentForm` does for the newly loaded agent.
        act(() => {
          capturedFormMethods!.setValue('id', 'agent-B', { shouldDirty: false });
          capturedFormMethods!.setValue('instructionsSource', 'inline', { shouldDirty: false });
          capturedFormMethods!.setValue('instructionsPrompt', null, { shouldDirty: false });
          capturedFormMethods!.setValue('name', 'Renamed B', { shouldDirty: true });
        });

        mockUpdateAgent.mockResolvedValueOnce(
          createMockAgent({
            id: 'agent-B',
            name: 'Renamed B',
            version: 1,
            instructionsPrompt: null,
          }),
        );

        fireEvent.submit(container.querySelector('form')!);
        await act(async () => {
          mockFormSubmitHandler?.();
        });

        await waitFor(() => expect(mockUpdateAgent).toHaveBeenCalledTimes(1));
        expect(mockUpdateAgent.mock.calls[0][0].agent_id).toBe('agent-B');
        expect(mockUpdateAgent.mock.calls[0][0].data).not.toHaveProperty('instructionsPrompt');
      });

      it("withholds instructionsPrompt from a save made while the newly selected agent's expanded query is still loading", async () => {
        /** Regression: `AgentSelect`'s `instructionsPromptReady` false branch keeps the
         *  form's prior link instead of clearing it, so switching to agent B while its
         *  expanded query is still pending leaves the form holding agent A's link. Saving
         *  any other field before that query resolves must not patch the stale link onto
         *  agent B. */
        const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();
        const mockUseGetExpandedAgentByIdQuery =
          useGetExpandedAgentByIdQuery as jest.MockedFunction<typeof useGetExpandedAgentByIdQuery>;

        // Agent A is open, linked to group_1.
        mockAgentPanelContext = { ...mockAgentPanelContext, agent_id: 'agent-A' };
        mockAgentQuery(mockUseGetAgentByIdQuery, {
          id: 'agent-A',
          name: 'Agent A',
          version: 2,
          instructionsPrompt: link,
        });
        mockFormDefaults = {
          id: 'agent-A',
          instructionsSource: 'prompt',
          instructionsPrompt: link,
        };

        const Wrapper = createWrapper();
        const { container, rerender } = render(<AgentPanel />, { wrapper: Wrapper });

        // Switch to agent B: its basic query resolves but the expanded query is still pending.
        mockAgentPanelContext = { ...mockAgentPanelContext, agent_id: 'agent-B' };
        mockUseGetAgentByIdQuery.mockReturnValue({
          data: createMockAgent({ id: 'agent-B', name: 'Agent B', version: 1 }),
          isInitialLoading: false,
        } as any);
        mockUseGetExpandedAgentByIdQuery.mockReturnValue({
          data: undefined,
          isError: false,
          refetch: jest.fn(),
        } as any);
        rerender(<AgentPanel />);

        await screen.findByText('Loading...');

        // The form keeps agent A's link; the user edits an unrelated field and saves.
        fireEvent.submit(container.querySelector('form')!);
        await act(async () => {
          mockFormSubmitHandler?.();
        });
        expect(mockUpdateAgent).not.toHaveBeenCalled();

        act(() => {
          capturedFormMethods!.setValue('id', 'agent-B', { shouldDirty: false });
          capturedFormMethods!.setValue('name', 'Renamed B', { shouldDirty: true });
        });

        mockUpdateAgent.mockResolvedValueOnce(
          createMockAgent({ id: 'agent-B', name: 'Renamed B', version: 1 }),
        );

        fireEvent.submit(container.querySelector('form')!);
        await act(async () => {
          mockFormSubmitHandler?.();
        });

        await waitFor(() => expect(mockUpdateAgent).toHaveBeenCalledTimes(1));
        expect(mockUpdateAgent.mock.calls[0][0].agent_id).toBe('agent-B');
        expect(mockUpdateAgent.mock.calls[0][0].data).not.toHaveProperty('instructionsPrompt');
      });

      it("withholds instructionsPrompt from a save made while the newly selected agent's expanded query errored", async () => {
        const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();
        const mockUseGetExpandedAgentByIdQuery =
          useGetExpandedAgentByIdQuery as jest.MockedFunction<typeof useGetExpandedAgentByIdQuery>;

        // Agent A is open, linked to group_1.
        mockAgentPanelContext = { ...mockAgentPanelContext, agent_id: 'agent-A' };
        mockAgentQuery(mockUseGetAgentByIdQuery, {
          id: 'agent-A',
          name: 'Agent A',
          version: 2,
          instructionsPrompt: link,
        });
        mockFormDefaults = {
          id: 'agent-A',
          instructionsSource: 'prompt',
          instructionsPrompt: link,
        };

        const Wrapper = createWrapper();
        const { container, rerender } = render(<AgentPanel />, { wrapper: Wrapper });

        // Switch to agent B: its expanded query fails outright.
        mockAgentPanelContext = { ...mockAgentPanelContext, agent_id: 'agent-B' };
        mockUseGetAgentByIdQuery.mockReturnValue({
          data: createMockAgent({ id: 'agent-B', name: 'Agent B', version: 1 }),
          isInitialLoading: false,
        } as any);
        mockUseGetExpandedAgentByIdQuery.mockReturnValue({
          data: undefined,
          isError: true,
          refetch: jest.fn(),
        } as any);
        rerender(<AgentPanel />);

        await screen.findByRole('alert');

        fireEvent.submit(container.querySelector('form')!);
        await act(async () => {
          mockFormSubmitHandler?.();
        });
        expect(mockUpdateAgent).not.toHaveBeenCalled();

        act(() => {
          capturedFormMethods!.setValue('id', 'agent-B', { shouldDirty: false });
          capturedFormMethods!.setValue('name', 'Renamed B', { shouldDirty: true });
        });

        mockUpdateAgent.mockResolvedValueOnce(
          createMockAgent({ id: 'agent-B', name: 'Renamed B', version: 1 }),
        );

        fireEvent.submit(container.querySelector('form')!);
        await act(async () => {
          mockFormSubmitHandler?.();
        });

        await waitFor(() => expect(mockUpdateAgent).toHaveBeenCalledTimes(1));
        expect(mockUpdateAgent.mock.calls[0][0].agent_id).toBe('agent-B');
        expect(mockUpdateAgent.mock.calls[0][0].data).not.toHaveProperty('instructionsPrompt');
      });

      it('sends instructionsPrompt once the expanded query is ready and the link actually changed', async () => {
        const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();

        mockAgentQuery(mockUseGetAgentByIdQuery, {
          name: 'Test Agent',
          version: 2,
          instructionsPrompt: null,
        });
        mockFormDefaults = { instructionsSource: 'inline', instructionsPrompt: null };

        mockUpdateAgent.mockResolvedValueOnce(
          createMockAgent({ name: 'Test Agent', version: 2, instructionsPrompt: link }),
        );

        const Wrapper = createWrapper();
        const { container } = render(<AgentPanel />, { wrapper: Wrapper });

        await waitFor(() => expect(mockAgentConfigStatus).toBe('ready'));

        act(() => {
          capturedFormMethods!.setValue('instructionsSource', 'prompt', { shouldDirty: true });
          capturedFormMethods!.setValue('instructionsPrompt', link, { shouldDirty: true });
        });

        fireEvent.submit(container.querySelector('form')!);
        await act(async () => {
          mockFormSubmitHandler?.();
        });

        await waitFor(() => expect(mockUpdateAgent).toHaveBeenCalledTimes(1));
        expect(mockUpdateAgent.mock.calls[0][0].data).toHaveProperty('instructionsPrompt', link);
      });

      describe('a restricted stub the editor cannot VIEW', () => {
        const stub = { source: 'native' as const, restricted: true as const };

        it('sends instructionsPrompt: null when switched to Inline', async () => {
          const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();

          mockAgentQuery(mockUseGetAgentByIdQuery, {
            name: 'Test Agent',
            version: 2,
            instructionsPrompt: stub,
          });
          mockFormDefaults = { instructionsSource: 'prompt', instructionsPrompt: stub };

          mockUpdateAgent.mockResolvedValueOnce(
            createMockAgent({ name: 'Test Agent', version: 2, instructionsPrompt: null }),
          );

          const Wrapper = createWrapper();
          const { container } = render(<AgentPanel />, { wrapper: Wrapper });

          await waitFor(() => expect(mockAgentConfigStatus).toBe('ready'));

          act(() => {
            capturedFormMethods!.setValue('instructionsSource', 'inline', { shouldDirty: true });
          });

          fireEvent.submit(container.querySelector('form')!);
          await act(async () => {
            mockFormSubmitHandler?.();
          });

          await waitFor(() => expect(mockUpdateAgent).toHaveBeenCalledTimes(1));
          expect(mockUpdateAgent.mock.calls[0][0].data).toHaveProperty('instructionsPrompt', null);
        });

        it('omits instructionsPrompt when kept and an unrelated field is edited', async () => {
          const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();

          mockAgentQuery(mockUseGetAgentByIdQuery, {
            name: 'Test Agent',
            version: 2,
            instructionsPrompt: stub,
          });
          mockFormDefaults = { instructionsSource: 'prompt', instructionsPrompt: stub };

          mockUpdateAgent.mockResolvedValueOnce(
            createMockAgent({ name: 'Renamed Agent', version: 2, instructionsPrompt: stub }),
          );

          const Wrapper = createWrapper();
          const { container } = render(<AgentPanel />, { wrapper: Wrapper });

          await waitFor(() => expect(mockAgentConfigStatus).toBe('ready'));

          act(() => {
            capturedFormMethods!.setValue('name', 'Renamed Agent', { shouldDirty: true });
          });

          fireEvent.submit(container.querySelector('form')!);
          await act(async () => {
            mockFormSubmitHandler?.();
          });

          await waitFor(() => expect(mockUpdateAgent).toHaveBeenCalledTimes(1));
          expect(mockUpdateAgent.mock.calls[0][0].data).not.toHaveProperty('instructionsPrompt');
        });

        it('sends the new link when replaced with a different group', async () => {
          const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();

          mockAgentQuery(mockUseGetAgentByIdQuery, {
            name: 'Test Agent',
            version: 2,
            instructionsPrompt: stub,
          });
          mockFormDefaults = { instructionsSource: 'prompt', instructionsPrompt: stub };

          mockUpdateAgent.mockResolvedValueOnce(
            createMockAgent({ name: 'Test Agent', version: 2, instructionsPrompt: link }),
          );

          const Wrapper = createWrapper();
          const { container } = render(<AgentPanel />, { wrapper: Wrapper });

          await waitFor(() => expect(mockAgentConfigStatus).toBe('ready'));

          act(() => {
            capturedFormMethods!.setValue('instructionsPrompt', link, { shouldDirty: true });
          });

          fireEvent.submit(container.querySelector('form')!);
          await act(async () => {
            mockFormSubmitHandler?.();
          });

          await waitFor(() => expect(mockUpdateAgent).toHaveBeenCalledTimes(1));
          expect(mockUpdateAgent.mock.calls[0][0].data).toHaveProperty('instructionsPrompt', link);
        });
      });
    });
  });
});

describe('AgentPanel - Select Agent', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockShowToast = jest.fn();
    mockFormDefaults = {};
    mockHasPermission = true;
    mockUserRole = 'USER';
    mockModelsQuery = createModelsQuery({ openai: ['gpt-4'] });
    mockAgentPanelContext = {
      activePanel: 'builder',
      agentsConfig: { allowedProviders: [], channels: undefined },
      setActivePanel: jest.fn(),
      endpointsConfig: { openai: {} },
      setCurrentAgentId: jest.fn(),
      agent_id: 'agent-123',
      revealChat: mockRevealChat,
    };
    const { mockUseGetAgentByIdQuery } = setupMocks();
    mockAgentQuery(mockUseGetAgentByIdQuery, {});
  });

  it('reveals the chat through the host before starting it with the agent', () => {
    render(<AgentPanel />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_select_agent' }));

    expect(mockRevealChat).toHaveBeenCalledTimes(1);
    expect(mockSelectAgent).not.toHaveBeenCalled();

    const start = mockRevealChat.mock.calls[0][0] as () => void;
    start();
    expect(mockSelectAgent).toHaveBeenCalledWith('agent-123');
  });
});

describe('AgentPanel - full page', () => {
  let address = '';
  const Address = () => {
    const { pathname, search } = useLocation();
    address = `${pathname}${search}`;
    return null;
  };
  const createPageWrapper = () => {
    const Wrapper = createWrapper();
    return ({ children }: { children: React.ReactNode }) => (
      <WorkspaceContext.Provider value={true}>
        <Wrapper>
          {children}
          <Address />
        </Wrapper>
      </WorkspaceContext.Provider>
    );
  };

  beforeEach(() => {
    jest.clearAllMocks();
    address = '';
    mockShowToast = jest.fn();
    mockFormSubmitHandler = null;
    capturedFormMethods = null;
    mockFooterProps = null;
    mockFormDefaults = {};
    mockHasPermission = true;
    mockPermissionsLoading = false;
    mockPermissionBits = undefined;
    mockRolePermissions = {};
    mockUserRole = 'USER';
    mockModelsQuery = createModelsQuery({ openai: ['gpt-4'] });
    mockAgentPanelContext = {
      activePanel: 'builder',
      agentsConfig: { allowedProviders: [], channels: undefined },
      setActivePanel: jest.fn(),
      endpointsConfig: { openai: {} },
      setCurrentAgentId: jest.fn(),
      agent_id: 'agent-123',
      revealChat: mockRevealChat,
    };
    const { mockUseGetAgentByIdQuery } = setupMocks();
    mockAgentQuery(mockUseGetAgentByIdQuery, { name: 'Test Agent', version: 2 });
  });

  it('offers history to the page form and reports a clean agent as saved', () => {
    render(<AgentPanel />, { wrapper: createPageWrapper() });

    expect(screen.getByText(/Agent Config/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'History' })).toBeInTheDocument();
    expect(mockFooterProps?.save).toBe('saved');
    expect(screen.getByTestId('agent-back')).toBeInTheDocument();
  });

  it('opens a chat at once when nothing is pending, and saves first when something is', () => {
    render(<AgentPanel />, { wrapper: createPageWrapper() });

    act(() => mockFooterProps?.onStartChat?.());
    expect(mockRevealChat).toHaveBeenCalledTimes(1);

    act(() => {
      capturedFormMethods?.setValue('name', 'Renamed', { shouldDirty: true });
    });
    act(() => mockFooterProps?.onStartChat?.());
    /* The chat waits for the save, so nothing more is revealed yet. */
    expect(mockRevealChat).toHaveBeenCalledTimes(1);
  });

  it.each(['Spring', 'Summer'])(
    'sends only the edit when saving the starter %s',
    async (starter) => {
      const { mockUpdateAgent } = setupMocks();
      const agent = createMockAgent({
        name: 'Test Agent',
        description: 'Test description',
        model: undefined,
        isPublic: true,
        tools: ['web_search', 'context'],
        memory_access: MemoryAccess.none,
        tool_resources: { context: { file_ids: ['spring'] } },
        avatar: { filepath: '/images/garden.png', source: 'local' },
        conversation_starters: ['Spring'],
      });
      const conversation_starters = [starter];
      mockFormDefaults = {
        agent: { ...agent, label: 'Test Agent', value: agent.id },
        tools: ['context'],
        model: '',
        memory_access: agent.memory_access,
        support_contact: { name: '' },
        web_search: true,
        end_after_tools: false,
        hide_sequential_outputs: false,
        conversation_starters,
      };
      mockUpdateAgent.mockResolvedValue({ ...agent, isPublic: undefined, conversation_starters });
      await renderAndSubmitForm();
      const edits = starter === 'Spring' ? {} : { conversation_starters };
      await waitFor(() => expect(mockUpdateAgent.mock.calls[0]?.[0].data).toEqual(edits));
      expect(capturedFormMethods?.getValues('agent')?.isPublic).toBe(true);
    },
  );

  it.each([SkillsScope.none, SkillsScope.selected, SkillsScope.all])(
    'pins %s for legacy picks and keeps chain order',
    async (scope) => {
      const { mockUpdateAgent } = setupMocks();
      const agent = createMockAgent({
        name: 'Test Agent',
        description: 'Test description',
        skills: ['garden'],
        skills_enabled: true,
        agent_ids: ['first', 'second'],
      });
      const edits = {
        skills_enabled: scope !== SkillsScope.none,
        skills_scope: scope,
        agent_ids: ['second', 'first'],
      };
      mockFormDefaults = {
        agent: { ...agent, label: 'Test Agent', value: agent.id },
        skills: agent.skills,
        ...edits,
      };
      mockUpdateAgent.mockResolvedValue({ ...agent, ...edits });
      await renderAndSubmitForm();
      await waitFor(() => expect(mockUpdateAgent.mock.calls[0]?.[0].data).toEqual(edits));
    },
  );

  it('keeps the model selection even when only the picture is dirty', async () => {
    const { mockUpdateAgent } = setupMocks();
    const agent = createMockAgent({ name: 'Test Agent', description: 'Test description' });
    mockFormDefaults = { agent: { ...agent, label: 'Test Agent', value: agent.id } };
    mockUpdateAgent.mockResolvedValue(agent);
    render(<AgentPanel />, { wrapper: createPageWrapper() });
    const avatar_file = new File(['garden'], 'garden.png');
    act(() => {
      capturedFormMethods?.setValue('model', 'gpt-4o');
      capturedFormMethods?.setValue('avatar_file', avatar_file, { shouldDirty: true });
      capturedFormMethods?.setValue('avatar_action', 'upload', { shouldDirty: true });
    });
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    act(() => mockFormSubmitHandler?.());
    const edits = { model: 'gpt-4o', provider: agent.provider, model_parameters: {}, avatar_file };
    await waitFor(() => expect(mockUpdateAgent.mock.calls[0]?.[0].data).toEqual(edits));
  });

  it('stores the starter still on the free line when the save shortcut is pressed', async () => {
    const { mockUpdateAgent } = setupMocks();
    mockUpdateAgent.mockResolvedValue(createMockAgent({ version: 3 }));
    mockFormDefaults = {
      conversation_starters: ['First'],
      conversation_starter_draft: ' Still typing ',
    };
    render(<AgentPanel />, { wrapper: createPageWrapper() });

    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    act(() => {
      mockFormSubmitHandler?.();
    });

    await waitFor(() => {
      expect(mockUpdateAgent.mock.calls[0]?.[0].data.conversation_starters).toEqual([
        'First',
        'Still typing',
      ]);
    });
  });

  describe('a chat started while the save runs', () => {
    const pendingUpdate = () => {
      const { mockUpdateAgent } = setupMocks();
      let finish: () => void = () => undefined;
      mockUpdateAgent.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(createMockAgent({ name: 'Renamed', version: 3 }));
          }),
      );
      return () => finish();
    };

    it('keeps the original save and queued chat when the form submits twice', async () => {
      const finish = pendingUpdate();
      const { container } = render(<AgentPanel />, { wrapper: createPageWrapper() });
      act(() => {
        capturedFormMethods?.setValue('name', 'Renamed', { shouldDirty: true });
      });
      const moves: string[] = [];
      act(() => {
        mockFooterProps?.onStartChat?.();
        mockLeave(
          () => moves.push('left'),
          () => moves.push('stayed'),
        );
      });
      fireEvent.submit(container.querySelector('form')!);
      act(() => mockFormSubmitHandler?.());
      await waitFor(() => expect(setupMocks().mockUpdateAgent).toHaveBeenCalled());
      await act(async () => {
        finish();
      });
      await waitFor(() => expect(mockRevealChat).toHaveBeenCalledTimes(1));
      expect(moves).toEqual(['stayed']);
    });

    it('saves a pending starter before opening the chat even without other changes', async () => {
      mockFormDefaults = { conversation_starter_draft: 'Still typing' };
      mockRevealChat.mockImplementationOnce((start) => start());
      const finish = pendingUpdate();
      render(<AgentPanel />, { wrapper: createPageWrapper() });
      act(() => mockFooterProps?.onStartChat?.());
      act(() => {
        mockFormSubmitHandler?.();
      });
      const { mockUpdateAgent } = setupMocks();
      await waitFor(() => {
        expect(mockUpdateAgent.mock.calls[0]?.[0].data.conversation_starters).toContain(
          'Still typing',
        );
      });
      expect(address).not.toContain('/c/new');
      await act(async () => {
        finish();
      });
      await waitFor(() => expect(address).toBe('/c/new?endpoint=agents&agent_id=agent-123'));
    });

    it('starts no second save while one is still running', async () => {
      const finish = pendingUpdate();
      render(<AgentPanel />, { wrapper: createPageWrapper() });
      act(() => {
        capturedFormMethods?.setValue('name', 'Renamed', { shouldDirty: true });
      });
      act(() => mockFooterProps?.onStartChat?.());
      act(() => {
        mockFormSubmitHandler?.();
      });
      await waitFor(() => expect(setupMocks().mockUpdateAgent).toHaveBeenCalledTimes(1));
      mockFormSubmitHandler = null;
      act(() => mockFooterProps?.onStartChat?.());
      expect(mockFormSubmitHandler).toBeNull();
      await act(async () => {
        finish();
      });
      expect(setupMocks().mockUpdateAgent).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['drops what the switch to a remote agent cleared', 'agent-123', []],
      ['keeps the tools of an agent opened meanwhile', 'agent-456', ['calculator']],
    ])('%s', async (_name, openId, tools) => {
      const sdk_runtime = { id: 'travel', protocolVersion: 1 as const };
      mockAgentPanelContext.endpointsConfig = {
        openai: {},
        agents: { a2aAgents: [{ id: 'travel', label: 'Travel desk' }] },
      };
      const finish = pendingUpdate();
      render(<AgentPanel />, { wrapper: createPageWrapper() });
      act(() => {
        capturedFormMethods?.setValue('id', 'agent-123');
        capturedFormMethods?.setValue('sdk_runtime', sdk_runtime, { shouldDirty: true });
      });
      act(() => mockFooterProps?.onStartChat?.());
      act(() => {
        mockFormSubmitHandler?.();
      });
      await waitFor(() => expect(setupMocks().mockUpdateAgent).toHaveBeenCalledTimes(1));
      act(() => {
        capturedFormMethods?.setValue('id', openId);
        capturedFormMethods?.setValue('sdk_runtime', sdk_runtime);
        capturedFormMethods?.setValue('tools', ['calculator']);
      });
      await act(async () => {
        finish();
      });
      await waitFor(() => expect(mockShowToast).toHaveBeenCalled());
      expect(capturedFormMethods?.getValues('tools')).toEqual(tools);
    });

    it('keeps the picture and other edits for retry if their save fails', async () => {
      const { mockUpdateAgent } = setupMocks();
      mockUpdateAgent.mockRejectedValueOnce(new Error('upload failed'));
      render(<AgentPanel />, { wrapper: createPageWrapper() });
      act(() => {
        capturedFormMethods?.setValue('name', 'Renamed', { shouldDirty: true });
        capturedFormMethods?.setValue('avatar_action', 'upload', { shouldDirty: true });
        capturedFormMethods?.setValue(
          'avatar_file',
          new File(['x'], 'a.png', { type: 'image/png' }),
        );
      });
      act(() => mockFooterProps?.onStartChat?.());
      act(() => {
        mockFormSubmitHandler?.();
      });
      await waitFor(() =>
        expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' })),
      );
      expect(mockUpdateAgent.mock.calls[0][0].data).toMatchObject({
        name: 'Renamed',
        avatar_file: capturedFormMethods?.getValues('avatar_file'),
      });
      expect(capturedFormMethods?.getValues('avatar_action')).toBe('upload');
      expect(mockRevealChat).not.toHaveBeenCalled();
    });

    it('stays in the editor when a field was edited before the save landed', async () => {
      const finish = pendingUpdate();
      render(<AgentPanel />, { wrapper: createPageWrapper() });
      act(() => {
        capturedFormMethods?.setValue('name', 'Renamed', { shouldDirty: true });
      });
      act(() => mockFooterProps?.onStartChat?.());
      act(() => {
        mockFormSubmitHandler?.();
      });
      await waitFor(() => expect(setupMocks().mockUpdateAgent).toHaveBeenCalled());
      await act(async () => {
        await capturedFormMethods
          ?.register('name')
          .onChange({ target: { name: 'name', value: 'Renamed again' }, type: 'change' });
      });
      await act(async () => {
        finish();
      });
      await waitFor(() =>
        expect(screen.queryByText('com_agents_editor_save_failed')).not.toBeInTheDocument(),
      );
      expect(mockRevealChat).not.toHaveBeenCalled();
      expect(capturedFormMethods?.getValues('name')).toBe('Renamed again');
    });
  });

  it('keeps a failed save on screen with a retry, until it is dismissed', async () => {
    const { mockUpdateAgent } = setupMocks();
    mockUpdateAgent.mockRejectedValue(new Error('Update failed'));
    const { container } = render(<AgentPanel />, { wrapper: createPageWrapper() });

    fireEvent.submit(container.querySelector('form')!);
    act(() => {
      mockFormSubmitHandler?.();
    });

    expect(await screen.findByText('com_agents_editor_save_failed')).toBeInTheDocument();
    expect(mockFooterProps?.save).toBe('failed');
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).toHaveAttribute('type', 'submit');

    fireEvent.click(screen.getByRole('button', { name: en.com_ui_dismiss }));
    await waitFor(() => {
      expect(screen.queryByText('com_agents_editor_save_failed')).not.toBeInTheDocument();
    });
  });

  /* The chat route begins from its address. Without the agent there, it began with whatever
     model or agent the browser used last. */
  it('names the agent in the address of the chat it starts', () => {
    render(<AgentPanel />, { wrapper: createPageWrapper() });
    act(() => mockFooterProps?.onStartChat?.());
    const start = mockRevealChat.mock.calls[0][0] as () => void;
    act(() => start());
    expect(mockResetNewConvo).toHaveBeenCalled();
    expect(mockSelectAgent).not.toHaveBeenCalled();
    expect(address).toBe('/c/new?endpoint=agents&agent_id=agent-123');
  });

  it('shows a viewer that the agent is read only and still opens a chat', () => {
    mockHasPermission = false;
    render(<AgentPanel />, { wrapper: createPageWrapper() });

    expect(screen.getAllByText('com_agents_editor_view_only').length).toBeGreaterThan(0);
    expect(screen.getByText('com_agents_editor_view_only_desc')).toBeInTheDocument();
    expect(screen.queryByText(/Agent Config/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('save-agent-button')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'com_agents_start_chat' }));
    const start = mockRevealChat.mock.calls[0][0] as () => void;
    act(() => start());
    expect(mockResetNewConvo).toHaveBeenCalled();
    expect(address).toBe('/c/new?endpoint=agents&agent_id=agent-123');
  });

  /* Issue 19037: until the permissions request answers, no grant reads as no access, and the
     panel drew "not available" for an agent its owner could edit. */
  it.each([
    ['sidebar', createWrapper, 'com_agents_not_available', () => screen.queryByText('Loading...')],
    [
      'page',
      createPageWrapper,
      'com_agents_editor_view_only',
      () => screen.queryByText('Loading...'),
    ],
  ] as const)(
    'holds the %s skeleton, not the denial, until the permissions request answers',
    (_layout, wrapper, denial, skeleton) => {
      mockHasPermission = false;
      mockPermissionsLoading = true;
      const { rerender } = render(<AgentPanel />, { wrapper: wrapper() });

      expect(screen.queryAllByText(denial)).toHaveLength(0);
      expect(screen.queryByTestId('agent-automations')).not.toBeInTheDocument();
      expect(skeleton()).toBeInTheDocument();

      mockPermissionsLoading = false;
      rerender(<AgentPanel />);

      expect(screen.queryAllByText(denial).length).toBeGreaterThan(0);
      expect(screen.getByTestId('agent-automations')).toBeInTheDocument();
      expect(skeleton()).not.toBeInTheDocument();
    },
  );

  it('supplies the model settings to the page without replacing the form', () => {
    mockAgentPanelContext.activePanel = 'model';
    render(<AgentPanel />, { wrapper: createPageWrapper() });

    expect(screen.getByText(/Agent Config/)).toBeInTheDocument();
    expect(screen.getByText('Model Panel')).toBeInTheDocument();
  });

  it.each([
    ['short name', { name: 'ab', email: '' }, 'name', 'com_ui_support_contact_name_min_length'],
    [
      'invalid email',
      { name: '', email: 'not-an-email' },
      'email',
      'com_ui_support_contact_email_invalid',
    ],
  ] as const)(
    'blocks saving from the builder panel and opens Advanced when support_contact has %s',
    async (_label, support_contact, field, expectedMessage) => {
      const { mockUseGetAgentByIdQuery, mockUpdateAgent } = setupMocks();
      mockAgentQuery(mockUseGetAgentByIdQuery, {});
      mockFormDefaults = { support_contact };

      await renderAndSubmitForm();

      await waitFor(() => {
        expect(mockAgentPanelContext.setActivePanel).toHaveBeenCalledWith('advanced');
      });
      expect(mockUpdateAgent).not.toHaveBeenCalled();
      expect(capturedFormMethods?.formState.errors.support_contact?.[field]?.message).toBe(
        expectedMessage,
      );
    },
  );
});
