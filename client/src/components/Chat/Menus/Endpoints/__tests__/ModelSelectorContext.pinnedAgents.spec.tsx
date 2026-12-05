import React from 'react';
import { act, render } from '@testing-library/react';
import { EModelEndpoint, PermissionBits } from 'librechat-data-provider';
import type {
  Agent,
  AgentListResponse,
  TAgentsMap,
  TEndpointsConfig,
} from 'librechat-data-provider';
import type { Endpoint } from '~/common';
import { ModelSelectorProvider, useModelSelectorContext } from '../ModelSelectorContext';
import { getDisplayValue } from '../utils';

type SelectAgents = (data: AgentListResponse) => Agent[] | undefined;

const mockUseListAgentsQuery = jest.fn();
const mockUseGetFavoritesQuery = jest.fn();
const mockOnSelectEndpoint = jest.fn();
const mockAnnouncePolite = jest.fn();
let mockFavoritesData: unknown = [];
let mockPermissionLevel = PermissionBits.EDIT;
let mockAgentsReady = true;
let mockEndpointsConfig: TEndpointsConfig = { [EModelEndpoint.agents]: {} as never };
let mockOnly: readonly string[] | undefined;
let mockAgentsMap: TAgentsMap = {};

jest.mock('~/data-provider', () => ({
  useGetEndpointsQuery: () => ({ data: mockEndpointsConfig }),
  useGetFavoritesQuery: (...args: unknown[]) => mockUseGetFavoritesQuery(...args),
  useListAgentsQuery: (...args: unknown[]) => mockUseListAgentsQuery(...args),
}));

jest.mock('~/Providers', () => ({
  useAgentsMapContext: () => mockAgentsMap,
  useAssistantsMapContext: () => ({}),
  useLiveAnnouncer: () => ({ announcePolite: mockAnnouncePolite }),
}));

jest.mock('~/hooks', () => ({
  useAgentDefaultPermissionLevel: () => mockPermissionLevel,
  useSelectorEffects: () => undefined,
  useKeyDialog: () => ({}),
  useEndpoints: ({ agents }: { agents?: Agent[] | null }) => {
    const endpoint: Endpoint = {
      value: 'agents',
      label: 'Agents',
      hasModels: true,
      icon: null,
      showMarketplace: true,
      models: (agents ?? []).map((agent) => ({
        name: agent.id,
        isGlobal: agent.isPublic ?? false,
      })),
      agentNames: (agents ?? []).reduce<Record<string, string>>((acc, agent) => {
        acc[agent.id] = agent.name || '';
        return acc;
      }, {}),
    };
    return { mappedEndpoints: [endpoint], endpointRequiresUserKey: () => false };
  },
  useLocalize: () => (key: string) => key,
}));

jest.mock('../ModelSelectorChatContext', () => ({
  useModelSelectorChatContext: () => ({
    getConversation: jest.fn(() => null),
    newConversation: jest.fn(),
    only: mockOnly,
  }),
}));

jest.mock('~/hooks/Input/useSelectMention', () => ({
  __esModule: true,
  default: () => ({ onSelectEndpoint: mockOnSelectEndpoint, onSelectSpec: jest.fn() }),
}));

jest.mock('~/hooks/useCatalogWarmup', () => ({ useCatalogReady: () => mockAgentsReady }));

jest.mock('~/hooks/Agents/specs', () => ({ __esModule: true, default: () => [] }));

const own = { id: 'agent_own', name: 'Own', model: 'gpt-4o', isEditable: true } as Agent;
const pinnedShared = {
  id: 'agent_pinned',
  name: 'Study Tutor',
  model: 'claude-sonnet',
  isEditable: false,
  isPublic: true,
} as Agent;
const otherShared = {
  id: 'agent_other',
  name: 'Writing Coach',
  model: 'gpt-4o-mini',
  isEditable: false,
  isPublic: true,
} as Agent;
const response = { data: [own, pinnedShared, otherShared] } as AgentListResponse;

let latestContext: ReturnType<typeof useModelSelectorContext> | undefined;

function ContextProbe() {
  latestContext = useModelSelectorContext();
  return null;
}

const renderProvider = () =>
  render(
    <ModelSelectorProvider startupConfig={undefined}>
      <ContextProbe />
    </ModelSelectorProvider>,
  );

/** Renders the provider and returns the `select` it passed to the agent list query. */
const renderAndGetSelect = (): SelectAgents => {
  renderProvider();
  const calls = mockUseListAgentsQuery.mock.calls;
  return calls[calls.length - 1][1].select as SelectAgents;
};

describe('ModelSelectorProvider agent list', () => {
  beforeEach(() => {
    mockUseListAgentsQuery.mockReset();
    mockUseGetFavoritesQuery.mockReset();
    mockOnSelectEndpoint.mockReset();
    mockAnnouncePolite.mockReset();
    mockUseGetFavoritesQuery.mockImplementation(() => ({ data: mockFavoritesData }));
    mockUseListAgentsQuery.mockImplementation(
      (_params: unknown, options?: { select?: SelectAgents }) => ({
        data: options?.select ? options.select(response) : response.data,
      }),
    );
    mockFavoritesData = [];
    mockPermissionLevel = PermissionBits.EDIT;
    mockAgentsReady = true;
    mockEndpointsConfig = { [EModelEndpoint.agents]: {} as never };
    mockOnly = undefined;
    mockAgentsMap = {
      [own.id]: own,
      [pinnedShared.id]: pinnedShared,
      [otherShared.id]: otherShared,
    };
    latestContext = undefined;
  });

  it('lists pinned agents the user cannot edit when the marketplace limits it to editable agents', () => {
    mockFavoritesData = [{ agentId: 'agent_pinned' }, { model: 'gpt-x', endpoint: 'openAI' }];
    expect(renderAndGetSelect()(response)).toEqual([own, pinnedShared]);
    expect(mockUseGetFavoritesQuery).toHaveBeenCalledWith({ enabled: true });
  });

  it('keeps unpinned agents the user cannot edit out of the list', () => {
    expect(renderAndGetSelect()(response)).toEqual([own]);
  });

  it('lists every viewable agent when the marketplace is off and skips fetching favorites', () => {
    mockPermissionLevel = PermissionBits.VIEW;
    expect(renderAndGetSelect()(response)).toEqual([own, pinnedShared, otherShared]);
    expect(mockUseGetFavoritesQuery).toHaveBeenCalledWith({ enabled: false });
  });

  it('skips fetching favorites before agents catalog is ready, when agents endpoint is absent, or in non-agent host mode', () => {
    mockAgentsReady = false;
    renderProvider();
    expect(mockUseGetFavoritesQuery).toHaveBeenLastCalledWith({ enabled: false });

    mockAgentsReady = true;
    mockEndpointsConfig = {};
    renderProvider();
    expect(mockUseGetFavoritesQuery).toHaveBeenLastCalledWith({ enabled: false });

    mockEndpointsConfig = { [EModelEndpoint.agents]: {} as never };
    mockOnly = ['openai', 'anthropic'];
    renderProvider();
    expect(mockUseGetFavoritesQuery).toHaveBeenLastCalledWith({ enabled: false });
  });

  it('keeps the select callback stable when non-agent favorites or pin order change', () => {
    mockFavoritesData = [{ agentId: pinnedShared.id }, { agentId: own.id }];
    const { rerender } = renderProvider();
    const firstSelect = mockUseListAgentsQuery.mock.calls.at(-1)?.[1].select;

    mockFavoritesData = [
      { agentId: own.id },
      { model: 'gpt-4o', endpoint: 'openAI' },
      { agentId: pinnedShared.id },
    ];
    rerender(
      <ModelSelectorProvider startupConfig={undefined}>
        <ContextProbe />
      </ModelSelectorProvider>,
    );
    const secondSelect = mockUseListAgentsQuery.mock.calls.at(-1)?.[1].select;
    expect(secondSelect).toBe(firstSelect);
  });

  it('drops a view-only agent when unpinned without leaving a broken entry', () => {
    mockFavoritesData = [{ agentId: pinnedShared.id }];
    const { rerender } = renderProvider();

    expect(latestContext?.mappedEndpoints[0].models?.map((m) => m.name)).toEqual([
      own.id,
      pinnedShared.id,
    ]);

    mockFavoritesData = [];
    rerender(
      <ModelSelectorProvider startupConfig={undefined}>
        <ContextProbe />
      </ModelSelectorProvider>,
    );

    expect(latestContext?.mappedEndpoints[0].models?.map((m) => m.name)).toEqual([own.id]);
    expect(latestContext?.mappedEndpoints[0].agentNames).toEqual({ [own.id]: own.name });
  });

  it('leaves no broken entry for a deleted or no-longer-shared pinned agent', () => {
    mockFavoritesData = [{ agentId: 'agent_deleted' }, { agentId: 'agent_unshared' }];
    renderProvider();

    expect(latestContext?.mappedEndpoints[0].models?.map((m) => m.name)).toEqual([own.id]);
    expect(latestContext?.mappedEndpoints[0].agentNames).toEqual({ [own.id]: own.name });
  });

  it('resolves and selects a pinned view-only agent cleanly', () => {
    mockFavoritesData = [{ agentId: pinnedShared.id }];
    renderProvider();

    const agentsEndpoint = latestContext!.mappedEndpoints[0];
    expect(agentsEndpoint.agentNames?.[pinnedShared.id]).toBe('Study Tutor');

    act(() => {
      latestContext!.handleSelectModel(agentsEndpoint, pinnedShared.id);
    });

    expect(mockOnSelectEndpoint).toHaveBeenCalledWith(EModelEndpoint.agents, {
      agent_id: pinnedShared.id,
      model: pinnedShared.model,
    });
    expect(latestContext?.selectedValues).toEqual({
      endpoint: EModelEndpoint.agents,
      model: pinnedShared.id,
      modelSpec: '',
    });
    expect(
      getDisplayValue({
        localize: ((key: string) => key) as never,
        mappedEndpoints: latestContext!.mappedEndpoints,
        selectedValues: latestContext!.selectedValues,
        modelSpecs: [],
        agentsMap: mockAgentsMap,
      }),
    ).toBe('Study Tutor');
    expect(mockAnnouncePolite).toHaveBeenCalledTimes(1);
  });

  it('handles non-array or nullish favorite entries safely', () => {
    mockFavoritesData = [null, undefined, { agentId: pinnedShared.id }];
    expect(renderAndGetSelect()(response)).toEqual([own, pinnedShared]);

    mockFavoritesData = null;
    expect(renderAndGetSelect()(response)).toEqual([own]);
  });
});
