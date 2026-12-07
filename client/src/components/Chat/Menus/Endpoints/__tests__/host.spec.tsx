import { fireEvent, render, screen } from '@testing-library/react';
import type { Endpoint } from '~/common';
import { ModelSelectorHostProvider, ModelSelectorChatProvider } from '../ModelSelectorChatContext';
import { ModelSelectorProvider, useModelSelectorContext } from '../ModelSelectorContext';

const mockSelectEndpoint = jest.fn();
const mockSelectSpec = jest.fn();
const mockNewConversation = jest.fn();
const mockUseGetFavoritesQuery = jest.fn((_config?: unknown) => ({ data: [] }));
const endpoints: Endpoint[] = [
  { value: 'openai', label: 'OpenAI', hasModels: true, icon: null, models: [{ name: 'gpt-4o' }] },
  { value: 'anthropic', label: 'Anthropic', hasModels: true, icon: null },
  { value: 'agents', label: 'Agents', hasModels: true, icon: null },
  { value: 'assistants', label: 'Assistants', hasModels: true, icon: null },
  { value: 'keyless', label: 'Keyless', hasModels: false, icon: null },
];

jest.mock('recoil', () => ({
  ...jest.requireActual('recoil'),
  useRecoilValue: (key: string) =>
    (({ endpoint: 'openai', model: 'gpt-4o' }) as Record<string, string | undefined>)[key] ?? '',
}));
jest.mock('~/store', () => ({
  __esModule: true,
  default: {
    conversationSpecByIndex: () => 'spec',
    conversationModelByIndex: () => 'model',
    conversationAgentIdByIndex: () => 'agent',
    conversationEndpointByIndex: () => 'endpoint',
    conversationAssistantIdByIndex: () => 'assistant',
  },
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useGetConversation: () => () => null,
  useNewConvo: () => ({ newConversation: mockNewConversation }),
  useAgentDefaultPermissionLevel: () => 1,
  useSelectorEffects: jest.fn(),
  useKeyDialog: () => ({ keyDialogOpen: false, onOpenChange: jest.fn() }),
  useEndpoints: ({ only }: { only?: readonly string[] }) => ({
    mappedEndpoints: only ? endpoints.filter((item) => only.includes(item.value)) : endpoints,
    endpointRequiresUserKey: () => false,
  }),
}));
jest.mock('~/Providers', () => ({
  useAgentsMapContext: () => ({}),
  useAssistantsMapContext: () => ({}),
  useLiveAnnouncer: () => ({ announcePolite: jest.fn() }),
}));
jest.mock('~/data-provider', () => ({
  useGetEndpointsQuery: () => ({ data: { agents: {} } }),
  useGetFavoritesQuery: (config?: unknown) => mockUseGetFavoritesQuery(config),
  useListAgentsQuery: () => ({ data: [] }),
}));
jest.mock('~/hooks/Input/useSelectMention', () => ({
  __esModule: true,
  default: () => ({ onSelectEndpoint: mockSelectEndpoint, onSelectSpec: mockSelectSpec }),
}));
jest.mock('~/hooks/useCatalogWarmup', () => ({ useCatalogReady: () => true }));
jest.mock('~/hooks/Agents/specs', () => ({
  __esModule: true,
  default: () => [{ name: 'house-spec', preset: { endpoint: 'openai', model: 'gpt-4o' } }],
}));

function Probe() {
  const { mappedEndpoints, modelSpecs, selectedValues, handleSelectModel, handleSelectEndpoint } =
    useModelSelectorContext();
  return (
    <div>
      <output data-testid="endpoints">{mappedEndpoints.map((item) => item.value).join(',')}</output>
      <output data-testid="specs">{modelSpecs.map((spec) => spec.name).join(',')}</output>
      <output data-testid="selected">{`${selectedValues.endpoint}/${selectedValues.model}`}</output>
      <button type="button" onClick={() => handleSelectModel(endpoints[1], 'claude-opus')}>
        {'pick model'}
      </button>
      <button type="button" onClick={() => handleSelectEndpoint(endpoints[4])}>
        {'pick endpoint'}
      </button>
    </div>
  );
}

beforeEach(() => jest.clearAllMocks());

describe('model selector driven by a host', () => {
  const onSelectModel = jest.fn();
  const mount = () =>
    render(
      <ModelSelectorHostProvider
        endpoint="openai"
        model="gpt-4o"
        only={['openai', 'anthropic']}
        onSelectModel={onSelectModel}
      >
        <ModelSelectorProvider startupConfig={undefined}>
          <Probe />
        </ModelSelectorProvider>
      </ModelSelectorHostProvider>,
    );

  it('lists only the endpoints the host can store, and no model specs', () => {
    mount();
    expect(screen.getByTestId('endpoints')).toHaveTextContent(/^openai,anthropic$/);
    expect(screen.getByTestId('specs')).toBeEmptyDOMElement();
    expect(screen.getByTestId('selected')).toHaveTextContent('openai/gpt-4o');
    expect(mockUseGetFavoritesQuery).toHaveBeenCalledWith({ enabled: false });
  });

  it('hands a pick to the host instead of starting a conversation', () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'pick model' }));

    expect(onSelectModel).toHaveBeenCalledWith('anthropic', 'claude-opus');
    expect(mockSelectEndpoint).not.toHaveBeenCalled();
    expect(mockNewConversation).not.toHaveBeenCalled();
    expect(screen.getByTestId('selected')).toHaveTextContent('anthropic/claude-opus');
  });

  it('does not take an endpoint that has no model to store', () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'pick endpoint' }));
    expect(onSelectModel).not.toHaveBeenCalled();
    expect(mockSelectEndpoint).not.toHaveBeenCalled();
    expect(screen.getByTestId('selected')).toHaveTextContent('openai/gpt-4o');
  });
});

describe('model selector driven by the chat', () => {
  const mount = () =>
    render(
      <ModelSelectorChatProvider>
        <ModelSelectorProvider startupConfig={undefined}>
          <Probe />
        </ModelSelectorProvider>
      </ModelSelectorChatProvider>,
    );

  it('still lists every endpoint and the configured specs', () => {
    mount();
    expect(screen.getByTestId('endpoints')).toHaveTextContent(
      'openai,anthropic,agents,assistants,keyless',
    );
    expect(screen.getByTestId('specs')).toHaveTextContent('house-spec');
  });

  it('still starts a conversation with a picked model or a model-less endpoint', () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'pick model' }));
    expect(mockSelectEndpoint).toHaveBeenCalledWith('anthropic', { model: 'claude-opus' });

    fireEvent.click(screen.getByRole('button', { name: 'pick endpoint' }));
    expect(mockSelectEndpoint).toHaveBeenCalledWith('keyless');
  });
});
