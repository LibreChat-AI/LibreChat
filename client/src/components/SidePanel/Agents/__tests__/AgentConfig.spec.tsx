import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '@librechat/client';
import { FormProvider, useForm } from 'react-hook-form';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AgentCapabilities, EModelEndpoint, mergeFileConfig } from 'librechat-data-provider';
import type { AgentForm } from '~/common';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import AgentConfig from '../AgentConfig';

const mockEndpointsConfig = {
  [EModelEndpoint.openAI]: { userProvide: false, order: 0 },
  [EModelEndpoint.agents]: { userProvide: false, order: 1 },
};

const mockModelsData = { [EModelEndpoint.openAI]: ['gpt-4o'] };
const mockCapabilities = [AgentCapabilities.context, AgentCapabilities.skills];
const mockFileConfig = mergeFileConfig({ endpoints: { default: { fileLimit: 10 } } });

jest.mock('~/data-provider', () => ({
  useGetEndpointsQuery: ({ select }: { select?: (data: unknown) => unknown } = {}) => ({
    data: select ? select(mockEndpointsConfig) : mockEndpointsConfig,
    isLoading: false,
    failureCount: 0,
  }),
  useModelCatalog: () => ({
    data: mockModelsData,
    endpointQueries: {},
  }),
  useGetStartupConfig: () => ({
    data: {
      modelSpecs: { list: [] },
      sharePointFilePickerEnabled: false,
      interface: {},
    },
    isLoading: false,
    failureCount: 0,
  }),
  useGetFileConfig: ({ select }: { select?: (data: unknown) => unknown } = {}) => ({
    data: select ? select(mockFileConfig) : mockFileConfig,
  }),
  useGetModelsQuery: () => ({ data: mockModelsData }),
  useGetFavoritesQuery: () => ({ data: [] }),
  useListAgentsQuery: () => ({ data: { data: [] } }),
  useSkillsInfiniteQuery: () => ({ data: { pages: [{ skills: [] }] } }),
  useDeleteAgentAction: () => ({ mutate: jest.fn() }),
  useGetAgentVersionsQuery: () => ({
    data: { versions: [] },
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  }),
  useRevertAgentVersionMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useGetExpandedAgentByIdQuery: () => ({ data: undefined }),
  useGetAgentCategoriesQuery: () => ({
    data: [
      { label: 'General', value: 'general' },
      { label: 'Research', value: 'research' },
    ],
  }),
  useGetUserKeyExpiry: () => ({ data: undefined }),
  useUpdateUserKeysMutation: () => ({ mutate: jest.fn() }),
  useUserKeyQuery: () => ({ data: undefined }),
  useGetAgentFiles: () => ({ data: [] }),
  useGetFiles: () => ({ data: [] }),
  useUploadFileMutation: () => ({ mutate: jest.fn() }),
  useDeleteFilesMutation: () => ({ mutate: jest.fn() }),
  useDeleteFilesFromTable: () => ({ deleteFiles: jest.fn() }),
  useUpdateFilesMutation: () => ({ mutate: jest.fn() }),
  useGetToolCalls: () => ({ data: [] }),
  useReasoningCapabilitiesQuery: () => ({ data: undefined, isError: false, isFetching: false }),
  useVerifyAgentToolAuth: () => ({ data: undefined }),
  useRemoveUserKeyMutation: () => ({ mutate: jest.fn() }),
}));

jest.mock('~/data-provider/Endpoints/models', () => ({
  useModelCatalog: () => ({
    data: mockModelsData,
    endpointQueries: {},
  }),
}));

jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({
    user: { id: 'user-1', role: 'USER' },
    isAuthenticated: true,
  }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAuthContext: () => ({
    user: { id: 'user-1', role: 'USER' },
    isAuthenticated: true,
  }),
  useHasAccess: () => true,
  useHasMemoryAccess: () => false,
  useShowMarketplace: () => false,
  useAgentCapabilities: jest.requireActual('~/hooks/Agents/useAgentCapabilities').default,
  useAgentFileConfig: jest.requireActual('~/hooks/Agents/useAgentFileConfig').default,
  useAgentDefaultPermissionLevel: () => 2,
  useAgentCategories: () => ({
    categories: [
      { label: 'General', value: 'general' },
      { label: 'Research', value: 'research' },
    ],
  }),
  useSkillActiveState: () => ({
    isActive: () => true,
    isLoading: false,
    isError: false,
    refetch: jest.fn(),
  }),
  useLazyEffect: () => {},
  useClockFormat: () => false,
  useEndpoints: jest.requireActual('~/hooks/Endpoint/useEndpoints').default,
  useKeyDialog: jest.requireActual('~/hooks/Endpoint/useKeyDialog').default,
  useSelectorEffects: () => {},
  useNewConvo: () => ({ newConversation: jest.fn() }),
  useDefaultConvo: () => jest.fn(),
  useGetConversation: () => jest.fn(),
  useCopyToClipboard: () => jest.fn(),
  useSharePointPicker: () => ({
    openSharePointPicker: jest.fn(),
    closeSharePointPicker: jest.fn(),
    cleanup: jest.fn(),
  }),
}));

jest.mock('~/Providers', () => ({
  useAgentPanelContext: () => ({
    agent_id: 'agent-1',
    setActivePanel: jest.fn(),
    endpointsConfig: mockEndpointsConfig,
    agentsConfig: {
      capabilities: mockCapabilities,
    },
    startupConfig: { modelSpecs: { list: [] } },
    regularTools: [],
    mcpServersMap: new Map(),
    actions: [],
    files: new Map(),
    setFiles: jest.fn(),
  }),
  useAgentsMapContext: () => ({}),
  useFileMapContext: () => ({}),
  useLiveAnnouncer: () => ({
    announcePolite: jest.fn(),
    announceAssertive: jest.fn(),
  }),
  useChatContext: () => ({
    conversation: null,
    index: 0,
  }),
}));

jest.mock('~/hooks/Files/useFileHandling', () => ({
  useFileHandlingNoChatContext: () => ({ handleFileChange: jest.fn() }),
}));

jest.mock('~/hooks/Files/useSharePointFileHandling', () => ({
  useSharePointFileHandlingNoChatContext: () => ({
    handleSharePointFiles: jest.fn(),
    isProcessing: false,
    downloadProgress: 0,
  }),
}));

jest.mock('~/hooks/MCP', () => ({
  useRemoveMCPTool: () => ({ removeTool: jest.fn() }),
  useVisibleTools: jest.requireActual('~/hooks/MCP/useVisibleTools').useVisibleTools,
}));

const providers = [{ label: 'OpenAI', value: EModelEndpoint.openAI }];

function renderConfig(workspace: boolean) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  function Harness() {
    const methods = useForm<AgentForm>({
      defaultValues: {
        id: 'agent-1',
        name: 'Test Agent',
        description: '',
        instructions: '',
        instructionsSource: 'inline',
        instructionsPrompt: null,
        provider: EModelEndpoint.openAI,
        model: 'gpt-4o',
        model_parameters: {} as AgentForm['model_parameters'],
        category: 'general',
        conversation_starters: [],
        conversation_starter_draft: '',
        tools: [],
        support_contact: { name: '', email: '' },
      } as Partial<AgentForm>,
    });

    return (
      <RecoilRoot>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ToastProvider>
              <WorkspaceContext.Provider value={workspace}>
                <FormProvider {...methods}>
                  <AgentConfig providers={providers} />
                </FormProvider>
              </WorkspaceContext.Provider>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>
      </RecoilRoot>
    );
  }

  return render(<Harness />);
}

describe('AgentConfig accessible labels and groups', () => {
  it.each([
    ['side panel', false],
    ['workspace page', true],
  ])('associates every rendered label with a valid control in %s mode', (_mode, workspace) => {
    const { container } = renderConfig(workspace);

    const labels = Array.from(container.querySelectorAll('label'));
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) {
      expect(label.control).not.toBeNull();
    }

    const modelButton = screen.getByRole('button', { name: 'com_ui_model gpt-4o' });
    expect(modelButton).toHaveAttribute('id', 'provider');

    const categoryTrigger = screen.getByRole('combobox', { name: 'com_ui_category' });
    expect(categoryTrigger).toHaveAttribute('id', 'category-selector');
    expect(categoryTrigger).toHaveAttribute('aria-required', 'true');
    const categoryLabel = container.querySelector(
      'label[for="category-selector"]',
    ) as HTMLLabelElement;
    expect(categoryLabel.control).toBe(categoryTrigger);

    expect(screen.getByRole('heading', { name: 'com_ui_instructions' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'com_ui_tools_section_title' })).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'com_agents_file_context_label' }),
    ).toBeInTheDocument();

    const supportGroup = screen.getByRole('group', { name: 'com_ui_support_contact' });
    expect(supportGroup).toContainElement(screen.getByLabelText('com_ui_support_contact_name'));
    expect(supportGroup).toContainElement(screen.getByLabelText('com_ui_support_contact_email'));
  });
});
