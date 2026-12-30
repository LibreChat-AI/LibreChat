import { createElement } from 'react';
import axios from 'axios';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useUpdateResourcePermissionsMutation } from 'librechat-data-provider/react-query';
import { dataService, PermissionBits, QueryKeys, ResourceType } from 'librechat-data-provider';
import type { Agent, AgentListResponse, GraphEdge } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import {
  useCreateAgentMutation,
  useUpdateAgentAction,
  useDeleteAgentAction,
  useDeleteAgentMutation,
  useDuplicateAgentMutation,
  useUpdateAgentMutation,
  useUploadAgentAvatarMutation,
  useRevertAgentVersionMutation,
  invalidateAgentMarketplaceQueries,
} from '../mutations';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      createAgent: jest.fn(),
      updateAgentAction: jest.fn(),
      deleteAgentAction: jest.fn(),
      deleteAgent: jest.fn(),
      updateAgent: jest.fn(),
      uploadAgentAvatar: jest.fn(),
      revertAgentVersion: jest.fn(),
      duplicateAgent: jest.fn(),
    },
  };
});

const createAgent = (id: string, edges: GraphEdge[] = [], isEditable?: boolean): Agent => ({
  id,
  name: id,
  description: null,
  created_at: 0,
  avatar: null,
  provider: 'openAI',
  model: 'test-model',
  model_parameters: {
    temperature: null,
    maxContextTokens: null,
    max_context_tokens: null,
    max_output_tokens: null,
    top_p: null,
    frequency_penalty: null,
    presence_penalty: null,
  },
  edges,
  ...(isEditable !== undefined ? { isEditable } : {}),
});

const createWrapper = (queryClient: QueryClient) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: queryClient }, children);
  };

describe('useDeleteAgentMutation', () => {
  it.each(['legacy', 'direct', 'team'] as const)(
    'prunes deleted %s targets from list and detail caches before refetch completes',
    async (kind) => {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const targetId = 'deleted';
      const parent = {
        ...createAgent('parent'),
        ...(kind === 'legacy' && { agent_ids: [targetId, 'kept'] }),
        subagents: {
          enabled: true,
          allowSelf: false,
          shareFiles: true,
          agent_ids: kind === 'direct' ? [targetId, 'kept'] : ['kept'],
          graphs:
            kind === 'team'
              ? [
                  {
                    type: 'team',
                    name: 'Team',
                    description: 'Team',
                    agent_ids: [targetId],
                    edges: [],
                    entry_agent_id: targetId,
                    result_agent_id: targetId,
                  },
                ]
              : [],
        },
      };
      const expected = {
        ...parent,
        ...(kind === 'legacy' && { agent_ids: ['kept'] }),
        subagents: { ...parent.subagents, agent_ids: ['kept'], graphs: [] },
      };
      const unrelated = {
        ...createAgent('unrelated'),
        subagents: { enabled: true, agent_ids: ['kept'] },
      };
      const keys = [
        [QueryKeys.agent, parent.id],
        [QueryKeys.agent, parent.id, 'expanded'],
      ];
      const listKey = [QueryKeys.agents, { requiredPermission: PermissionBits.VIEW }];
      const fetchParent = jest
        .fn()
        .mockResolvedValueOnce(parent)
        .mockResolvedValueOnce(parent)
        .mockImplementation(() => new Promise(() => {}));
      for (const key of keys) await queryClient.prefetchQuery(key, fetchParent);
      queryClient.setQueryData([QueryKeys.agent, unrelated.id], unrelated);
      queryClient.setQueryData<AgentListResponse>(listKey, {
        object: 'list',
        data: [parent, unrelated, createAgent(targetId)],
        first_id: parent.id,
        last_id: targetId,
        has_more: false,
      });
      jest.mocked(dataService.deleteAgent).mockResolvedValue();
      const { result } = renderHook(() => useDeleteAgentMutation(), {
        wrapper: createWrapper(queryClient),
      });

      await act(async () => {
        await result.current.mutateAsync({ agent_id: targetId });
      });

      await waitFor(() => expect(fetchParent).toHaveBeenCalledTimes(4));
      for (const key of keys) expect(queryClient.getQueryData(key)).toEqual(expected);
      expect(queryClient.getQueryData<AgentListResponse>(listKey)?.data).toEqual([
        expected,
        unrelated,
      ]);
      expect(queryClient.getQueryData([QueryKeys.agent, unrelated.id])).toBe(unrelated);
      queryClient.clear();
    },
  );

  it('refetches the file list after deletion, even with no file view mounted', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let stored = [{ file_id: 'agent-file' }];
    await queryClient.prefetchQuery([QueryKeys.files], async () => stored);
    jest.mocked(dataService.deleteAgent).mockImplementation(async () => {
      stored = [];
    });
    const { result } = renderHook(() => useDeleteAgentMutation(), {
      wrapper: createWrapper(queryClient),
    });

    await act(async () => {
      await result.current.mutateAsync({ agent_id: 'agent_with_files' });
    });

    await waitFor(() => expect(queryClient.getQueryData([QueryKeys.files])).toEqual([]));
    queryClient.clear();
  });

  it('refreshes only expanded agent caches with edges that reference the deleted agent', async () => {
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
        },
      },
    });
    const targetId = 'agent_target';
    const affectedId = 'agent_affected';
    const affectedSourceId = 'agent_affected_source';
    const unrelatedId = 'agent_unrelated';
    const affectedQueryKey = [QueryKeys.agent, affectedId, 'expanded'];
    const affectedSourceQueryKey = [QueryKeys.agent, affectedSourceId, 'expanded'];
    const unrelatedQueryKey = [QueryKeys.agent, unrelatedId, 'expanded'];
    const viewListKey = [QueryKeys.agents, { requiredPermission: PermissionBits.VIEW }];
    const staleAffectedAgent = createAgent(affectedId, [
      { from: affectedId, to: targetId, edgeType: 'handoff' },
    ]);
    const refreshedAffectedAgent = createAgent(affectedId);
    const staleAffectedSourceAgent = createAgent(affectedSourceId, [
      {
        from: [targetId, 'agent_surviving_source'],
        to: affectedSourceId,
        edgeType: 'handoff',
      },
    ]);
    const refreshedAffectedSourceAgent = createAgent(affectedSourceId, [
      { from: 'agent_surviving_source', to: affectedSourceId, edgeType: 'handoff' },
    ]);
    const locallyPrunedAffectedSourceAgent = createAgent(affectedSourceId, [
      { from: ['agent_surviving_source'], to: affectedSourceId, edgeType: 'handoff' },
    ]);
    const unrelatedAgent = createAgent(unrelatedId, [
      { from: unrelatedId, to: 'agent_other', edgeType: 'handoff' },
    ]);
    const affectedFetch = jest
      .fn<Promise<Agent>, []>()
      .mockResolvedValueOnce(staleAffectedAgent)
      .mockResolvedValue(refreshedAffectedAgent);
    const affectedSourceFetch = jest
      .fn<Promise<Agent>, []>()
      .mockResolvedValueOnce(staleAffectedSourceAgent)
      .mockResolvedValue(refreshedAffectedSourceAgent);
    const unrelatedFetch = jest.fn<Promise<Agent>, []>().mockResolvedValue(unrelatedAgent);

    await queryClient.prefetchQuery(affectedQueryKey, affectedFetch);
    await queryClient.prefetchQuery(affectedSourceQueryKey, affectedSourceFetch);
    await queryClient.prefetchQuery(unrelatedQueryKey, unrelatedFetch);
    queryClient.setQueryData<AgentListResponse>(viewListKey, {
      object: 'list',
      data: [staleAffectedAgent, staleAffectedSourceAgent, unrelatedAgent, createAgent(targetId)],
      first_id: affectedId,
      last_id: targetId,
      has_more: false,
    });
    queryClient.setQueryData([QueryKeys.agent, targetId], createAgent(targetId));
    queryClient.setQueryData([QueryKeys.agent, targetId, 'expanded'], createAgent(targetId));

    jest.mocked(dataService.deleteAgent).mockResolvedValue();
    const { result } = renderHook(() => useDeleteAgentMutation(), {
      wrapper: createWrapper(queryClient),
    });

    await act(async () => {
      await result.current.mutateAsync({ agent_id: targetId });
    });

    await waitFor(() => expect(affectedFetch).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(affectedSourceFetch).toHaveBeenCalledTimes(2));

    expect(queryClient.getQueryData(affectedQueryKey)).toEqual(refreshedAffectedAgent);
    expect(queryClient.getQueryData(affectedSourceQueryKey)).toEqual(refreshedAffectedSourceAgent);
    expect(unrelatedFetch).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(unrelatedQueryKey)).toEqual(unrelatedAgent);
    expect(queryClient.getQueryData<AgentListResponse>(viewListKey)?.data).toEqual([
      refreshedAffectedAgent,
      locallyPrunedAffectedSourceAgent,
      unrelatedAgent,
    ]);
    expect(queryClient.getQueryData([QueryKeys.agent, targetId])).toBeUndefined();
    expect(queryClient.getQueryData([QueryKeys.agent, targetId, 'expanded'])).toBeUndefined();
  });
});

describe('useUpdateAgentMutation', () => {
  it('preserves the list-cache isEditable flag after a successful update', async () => {
    /** MANAGE_AGENTS can PATCH agents the ACL marks non-editable. Mutation success must
     *  not promote those VIEW rows into the editable-only "My Agents" subset. */
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
        },
      },
    });
    const agentId = 'agent_view_only';
    const listKey = [QueryKeys.agents, { requiredPermission: PermissionBits.VIEW }];
    const cachedList: AgentListResponse = {
      object: 'list',
      data: [createAgent(agentId, [], false)],
      first_id: agentId,
      last_id: agentId,
      has_more: false,
    };
    queryClient.setQueryData(listKey, cachedList);

    const updatedAgent = createAgent(agentId);
    updatedAgent.name = 'Renamed';
    jest.mocked(dataService.updateAgent).mockResolvedValue(updatedAgent);

    const { result } = renderHook(() => useUpdateAgentMutation(), {
      wrapper: createWrapper(queryClient),
    });

    await act(async () => {
      await result.current.mutateAsync({ agent_id: agentId, data: { name: 'Renamed' } });
    });

    const listRes = queryClient.getQueryData<AgentListResponse>(listKey);
    expect(listRes?.data).toHaveLength(1);
    expect(listRes?.data[0]).toMatchObject({
      id: agentId,
      name: 'Renamed',
      isEditable: false,
    });
  });

  it('keeps the latest sharing choice through picture saves and restores', async () => {
    const client = new QueryClient();
    const id = 'agent_public';
    const key = [QueryKeys.agent, id, 'expanded'];
    const agent = { ...createAgent(id), _id: 'db', isPublic: true, version: 1 };
    const list = [QueryKeys.agents, { mine: 1 }];
    client.setQueryData(key, agent);
    client.setQueryData(list, { pages: [{ data: [agent] }], pageParams: [] });
    const wrapper = createWrapper(client);
    const share = renderHook(useUpdateResourcePermissionsMutation, { wrapper });
    jest.spyOn(axios, 'put').mockResolvedValue({ data: { results: { public: false } } });
    await act(async () => {
      await share.result.current.mutateAsync({
        resourceType: ResourceType.AGENT,
        resourceId: 'db',
        data: { public: false, updated: [], removed: [] },
      });
    });
    expect(client.getQueryData(key)).toEqual({ ...agent, isPublic: false });
    expect(client.getQueryData(list)).toMatchObject({ pages: [{ data: [{ isPublic: false }] }] });
    const saved = { ...createAgent(id), versions: [{}, {}] };
    jest.mocked(dataService.uploadAgentAvatar).mockResolvedValue(saved);
    const { result } = renderHook(() => useUploadAgentAvatarMutation(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ agent_id: id, formData: new FormData() });
    });
    expect(client.getQueryData(key)).toMatchObject({ isPublic: false, version: 2 });
    const restore = renderHook(() => useRevertAgentVersionMutation(), { wrapper });
    jest.mocked(dataService.revertAgentVersion).mockResolvedValue(createAgent(id));
    await act(async () => {
      await restore.result.current.mutateAsync({ agent_id: id, version_index: 0 });
    });
    expect(client.getQueryData(key)).toMatchObject({ isPublic: false, version: 2 });
  });

  it('writes the server response straight into the expanded cache, redaction included', async () => {
    /** Every full-agent response is now redacted server-side (PATCH, duplicate, revert,
     *  avatar, versions, actions), so the client no longer guards the cache against a
     *  write response that carries an unredacted link: it trusts and stores whatever
     *  `instructionsPrompt` the server returns, restricted stub or real link alike. */
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const agentId = 'agent_relinked';
    const expandedKey = [QueryKeys.agent, agentId, 'expanded'];
    const stub = { source: 'native' as const, restricted: true as const };
    queryClient.setQueryData<Agent>(expandedKey, {
      ...createAgent(agentId),
      instructionsPrompt: stub,
    });

    const newLink = {
      source: 'native' as const,
      groupId: 'group_2',
      selection: { type: 'production' as const },
    };
    const response = createAgent(agentId);
    response.instructionsPrompt = newLink;
    jest.mocked(dataService.updateAgent).mockResolvedValue(response);

    const { result } = renderHook(() => useUpdateAgentMutation(), {
      wrapper: createWrapper(queryClient),
    });

    await act(async () => {
      await result.current.mutateAsync({
        agent_id: agentId,
        data: { instructionsPrompt: newLink },
      });
    });

    expect(queryClient.getQueryData<Agent>(expandedKey)?.instructionsPrompt).toEqual(newLink);
  });
});

describe('useDuplicateAgentMutation', () => {
  it('marks the duplicated agent editable in the list cache', async () => {
    /** Duplicating grants ownership, so the new row is editable. Without this the row
     *  carries no `isEditable` and only survives the selector filter by failing open. */
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
        },
      },
    });
    const sourceId = 'agent_source';
    const duplicateId = 'agent_duplicate';
    const listKey = [QueryKeys.agents, { requiredPermission: PermissionBits.VIEW }];
    queryClient.setQueryData(listKey, {
      object: 'list',
      data: [createAgent(sourceId, [], false)],
      first_id: sourceId,
      last_id: sourceId,
      has_more: false,
    } satisfies AgentListResponse);

    jest
      .mocked(dataService.duplicateAgent)
      .mockResolvedValue({ agent: createAgent(duplicateId), actions: [] });

    const { result } = renderHook(() => useDuplicateAgentMutation(), {
      wrapper: createWrapper(queryClient),
    });

    await act(async () => {
      await result.current.mutateAsync({ agent_id: sourceId });
    });

    const listRes = queryClient.getQueryData<AgentListResponse>(listKey);
    expect(listRes?.data[0]).toMatchObject({ id: duplicateId, isEditable: true });
    /** The untouched source row keeps its own ACL flag. */
    expect(listRes?.data[1]).toMatchObject({ id: sourceId, isEditable: false });
  });
});

describe('authored agent selector caches', () => {
  const listKey = [QueryKeys.agents, { requiredPermission: PermissionBits.EDIT, mine: 1 }];
  const seed = (client: QueryClient) =>
    client.setQueryData(listKey, {
      object: 'list',
      data: [createAgent('agent_owned')],
      first_id: 'agent_owned',
      last_id: 'agent_owned',
      has_more: false,
    } satisfies AgentListResponse);

  it('updates the filtered option after a rename', async () => {
    const client = new QueryClient();
    seed(client);
    jest
      .mocked(dataService.updateAgent)
      .mockResolvedValue({ ...createAgent('agent_owned'), name: 'Renamed' });
    const { result } = renderHook(() => useUpdateAgentMutation(), {
      wrapper: createWrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ agent_id: 'agent_owned', data: { name: 'Renamed' } });
    });
    expect(client.getQueryData<AgentListResponse>(listKey)?.data[0].name).toBe('Renamed');
    client.clear();
  });

  it('removes a deleted agent from the filtered options', async () => {
    const client = new QueryClient();
    seed(client);
    jest.mocked(dataService.deleteAgent).mockResolvedValue();
    const { result } = renderHook(() => useDeleteAgentMutation(), {
      wrapper: createWrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ agent_id: 'agent_owned' });
    });
    expect(client.getQueryData<AgentListResponse>(listKey)?.data).toEqual([]);
    client.clear();
  });
});

describe('agent mutation callback invariants', () => {
  it('calls create success once with absent list caches', async () => {
    const client = new QueryClient();
    const onSuccess = jest.fn();
    jest.mocked(dataService.createAgent).mockResolvedValue(createAgent('new'));
    const { result } = renderHook(() => useCreateAgentMutation({ onSuccess }), {
      wrapper: createWrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({
        name: 'new',
        provider: 'openAI',
        model: 'test-model',
        model_parameters: createAgent('new').model_parameters,
      });
    });
    expect(onSuccess).toHaveBeenCalledTimes(1);
    client.clear();
  });

  it('calls update success once with absent list caches', async () => {
    const client = new QueryClient();
    const onSuccess = jest.fn();
    jest.mocked(dataService.updateAgent).mockResolvedValue(createAgent('owned'));
    const { result } = renderHook(() => useUpdateAgentMutation({ onSuccess }), {
      wrapper: createWrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ agent_id: 'owned', data: { name: 'new' } });
    });
    expect(onSuccess).toHaveBeenCalledTimes(1);
    client.clear();
  });

  it('calls delete success once with absent list caches', async () => {
    const client = new QueryClient();
    const onSuccess = jest.fn();
    jest.mocked(dataService.deleteAgent).mockResolvedValue();
    const { result } = renderHook(() => useDeleteAgentMutation({ onSuccess }), {
      wrapper: createWrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ agent_id: 'owned' });
    });
    expect(onSuccess).toHaveBeenCalledTimes(1);
    client.clear();
  });

  it('returns shared agents for deletion fallback instead of the authored subset', async () => {
    const client = new QueryClient();
    const onSuccess = jest.fn();
    const shared = createAgent('shared');
    for (const params of [
      { requiredPermission: PermissionBits.EDIT },
      { requiredPermission: PermissionBits.EDIT, mine: 1 },
    ]) {
      client.setQueryData([QueryKeys.agents, params], {
        object: 'list',
        data: params.mine ? [createAgent('owned')] : [createAgent('owned'), shared],
        first_id: 'owned',
        last_id: 'shared',
        has_more: false,
      });
    }
    jest.mocked(dataService.deleteAgent).mockResolvedValue();
    const { result } = renderHook(() => useDeleteAgentMutation({ onSuccess }), {
      wrapper: createWrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ agent_id: 'owned' });
    });
    expect(onSuccess.mock.calls.at(-1)?.[2]).toEqual([shared]);
    client.clear();
  });
});

it('calls action update success once with absent list caches', async () => {
  const client = new QueryClient();
  const onSuccess = jest.fn();
  const key = [QueryKeys.agent, 'owned'];
  client.setQueryData(key, { ...createAgent('owned'), isPublic: true, version: 3 });
  jest
    .mocked(dataService.updateAgentAction)
    .mockResolvedValue([
      createAgent('owned'),
      { agent_id: 'owned', action_id: 'action', version: 1, metadata: { domain: 'example.com' } },
    ]);
  const { result } = renderHook(() => useUpdateAgentAction({ onSuccess }), {
    wrapper: createWrapper(client),
  });
  await act(async () => {
    await result.current.mutateAsync({
      agent_id: 'owned',
      action_id: 'action',
      metadata: { domain: 'example.com' },
      functions: [],
    });
  });
  expect(onSuccess).toHaveBeenCalledTimes(1);
  expect(client.getQueryData(key)).toMatchObject({ isPublic: true, version: 3 });
  client.clear();
});

it('shows the sharing state that a save answers with, not the one from before', async () => {
  const client = new QueryClient();
  const key = [QueryKeys.agent, 'owned'];
  client.setQueryData(key, { ...createAgent('owned'), isPublic: false });
  jest
    .mocked(dataService.updateAgent)
    .mockResolvedValue({ ...createAgent('owned'), isPublic: true });
  const { result } = renderHook(() => useUpdateAgentMutation(), { wrapper: createWrapper(client) });
  await act(async () => {
    await result.current.mutateAsync({ agent_id: 'owned', data: { name: 'Renamed' } });
  });
  expect(client.getQueryData(key)).toMatchObject({ isPublic: true });
  client.clear();
});

it.each([
  [404, true],
  [500, false],
])('after a %i for a deleted action, reloads the lists: %s', async (status, reloads) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const actions = [QueryKeys.actions];
  const agent = [QueryKeys.agent, 'owned', 'expanded'];
  client.setQueryData(actions, [{ action_id: 'gone', metadata: {} }]);
  client.setQueryData(agent, createAgent('owned'));
  const error = Object.assign(new axios.AxiosError('refused'), { response: { status } });
  (dataService.deleteAgentAction as jest.Mock).mockRejectedValue(error);
  const onError = jest.fn();
  const { result } = renderHook(() => useDeleteAgentAction({ onError }), {
    wrapper: createWrapper(client),
  });
  await act(async () => {
    await result.current
      .mutateAsync({ agent_id: 'owned', action_id: 'gone' })
      .catch(() => undefined);
  });
  expect(onError).toHaveBeenCalledTimes(1);
  expect(client.getQueryState(actions)?.isInvalidated).toBe(reloads);
  expect(client.getQueryState(agent)?.isInvalidated).toBe(reloads);
  client.clear();
});

describe('invalidateAgentMarketplaceQueries', () => {
  it('marks paged agent lists stale, such as the workspace list, and leaves the selector lists alone', () => {
    const queryClient = new QueryClient();
    const paged = [QueryKeys.agents, { requiredPermission: PermissionBits.VIEW, limit: 25 }];
    const searched = [
      QueryKeys.agents,
      { requiredPermission: PermissionBits.VIEW, limit: 25, search: 'res' },
    ];
    const selector = [QueryKeys.agents, { requiredPermission: PermissionBits.VIEW }];
    for (const key of [paged, searched, selector]) {
      queryClient.setQueryData(key, { pages: [], pageParams: [] });
    }
    invalidateAgentMarketplaceQueries(queryClient);
    expect(queryClient.getQueryState(paged)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(searched)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(selector)?.isInvalidated).toBe(false);
  });
});
