import React, { useState, Fragment } from 'react';
import { RecoilRoot } from 'recoil';
import { getDefaultStore } from 'jotai';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  QueryKeys,
  dataService,
  Permissions,
  SystemRoles,
  EModelEndpoint,
  PermissionTypes,
} from 'librechat-data-provider';
import type {
  TConversation,
  Agent,
  TRole,
  TModelsConfig,
  TEndpointsConfig,
} from 'librechat-data-provider';
import { startupConfigKey } from '~/data-provider/Endpoints/queries';
import { navigationGenerationAtom } from '~/store/navigation';
import { useGetRole } from '~/data-provider/roles';
import { AuthContext } from '~/hooks/AuthContext';
import { isTargetReady } from '../ask/guards';
import useTarget from '../target';

jest.mock('../../../../../packages/data-provider/src/data-service', () => ({
  ...jest.requireActual('../../../../../packages/data-provider/src/data-service'),
  getModels: (...args: unknown[]) =>
    jest.requireMock('librechat-data-provider').dataService.getModels(...args),
}));

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService } };
});

jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider/Endpoints/queries'),
  ...jest.requireActual('~/data-provider/Agents/queries'),
}));

const conversation = (fields: Partial<TConversation> = {}): TConversation => ({
  conversationId: 'new',
  endpoint: EModelEndpoint.openAI,
  title: '',
  createdAt: '',
  updatedAt: '',
  ...fields,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function setup(
  initial: TConversation | null,
  endpoints?: TEndpointsConfig,
  cacheTime = 0,
  existingClient?: QueryClient,
  Access: React.ComponentType<{ children: React.ReactNode }> = Fragment,
) {
  const client =
    existingClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false, cacheTime } },
      logger: { log: console.log, warn: console.warn, error: () => {} },
    });
  client.setQueryData(
    [QueryKeys.endpoints],
    endpoints ?? {
      [EModelEndpoint.openAI]: { order: 0 },
      [EModelEndpoint.agents]: { order: 1 },
    },
  );
  client.setQueryData(startupConfigKey(false), { appTitle: 'Test' });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <RecoilRoot>
      <QueryClientProvider client={client}>
        <Access>{children}</Access>
      </QueryClientProvider>
    </RecoilRoot>
  );
  const hook = renderHook(
    () => {
      const [value, setValue] = useState(initial);
      const target = useTarget(value, setValue);
      return { value, setValue, target };
    },
    { wrapper },
  );
  return { ...hook, client };
}

/** Grants what the server's USER role grants now, read the way the app reads it. */
function ServerRole({ children }: { children: React.ReactNode }) {
  const { data: role } = useGetRole(SystemRoles.USER);
  const auth = {
    isAuthenticated: true,
    user: { id: 'user-1', role: SystemRoles.USER },
    roles: { [SystemRoles.USER]: role },
  };
  return <AuthContext.Provider value={auth as never}>{children}</AuthContext.Provider>;
}

beforeEach(() => {
  jest
    .spyOn(dataService, 'getStartupConfig')
    .mockResolvedValue({ appTitle: 'Test' } as Awaited<
      ReturnType<typeof dataService.getStartupConfig>
    >);
  jest.spyOn(dataService, 'getAIEndpoints').mockResolvedValue({
    [EModelEndpoint.openAI]: { order: 0 },
    [EModelEndpoint.agents]: { order: 1 },
  });
  jest.spyOn(dataService, 'getModels').mockImplementation(() => new Promise(() => {}));
  jest.spyOn(dataService, 'listAgents').mockImplementation(() => new Promise(() => {}));
});

it.each([false, true])(
  'waits for refreshed endpoints after recovered detail (old endpoint returns=%s)',
  async (restored) => {
    const retired = conversation({
      conversationId: 'saved',
      endpoint: EModelEndpoint.google,
      model: 'saved-model',
      spec: 'saved-spec',
    });
    const recovered = { ...retired, endpoint: EModelEndpoint.anthropic, model: 'recovered' };
    const endpoints = deferred<TEndpointsConfig>();
    jest.spyOn(dataService, 'getAIEndpoints').mockReturnValueOnce(endpoints.promise);
    jest.spyOn(dataService, 'getConversationById').mockResolvedValueOnce(recovered);
    const { result, client } = setup(retired, undefined, Infinity);
    client.setQueryData([QueryKeys.conversation, 'saved'], retired);
    await waitFor(() => expect(result.current.target.failed).toBe(true));
    await act(async () => result.current.target.retry());
    expect(result.current.value?.endpoint).toBe(EModelEndpoint.google);
    await act(async () =>
      endpoints.resolve({
        [EModelEndpoint.anthropic]: { order: 0 },
        ...(restored ? { [EModelEndpoint.google]: { order: 1 } } : {}),
      }),
    );
    await waitFor(() => expect(result.current.target.ready).toBe(true));
    expect(result.current.value?.endpoint).toBe(
      restored ? EModelEndpoint.google : EModelEndpoint.anthropic,
    );
  },
);

it('retries a retired saved spec and preserves active conversation settings', async () => {
  const retired = conversation({
    conversationId: 'saved',
    endpoint: EModelEndpoint.google,
    model: 'saved-model',
    spec: 'saved-spec',
    title: 'Open transcript',
  });
  const recovered = {
    ...retired,
    endpoint: EModelEndpoint.openAI,
    model: 'saved-model',
    title: 'Old server title',
  };
  const load = jest
    .spyOn(dataService, 'getConversationById')
    .mockResolvedValueOnce({ ...retired, targetResolutionFailed: true })
    .mockResolvedValueOnce(recovered);
  const { result, client } = setup(retired, undefined, Infinity);
  client.setQueryData([QueryKeys.conversation, 'saved'], retired);
  await waitFor(() => expect(result.current.target.failed).toBe(true));

  await act(async () => result.current.target.retry());
  expect(result.current.value).toEqual(retired);
  await act(async () => result.current.target.retry());
  await waitFor(() => expect(result.current.target.ready).toBe(true));
  expect(result.current.value).toMatchObject({
    endpoint: EModelEndpoint.openAI,
    title: retired.title,
  });
  expect(client.getQueryData([QueryKeys.conversation, 'saved'])).toMatchObject({
    endpoint: EModelEndpoint.openAI,
    title: retired.title,
  });
  expect(load.mock.calls.map(([id]) => id)).toEqual(['saved', 'saved']);
});

it.each(['navigation', 'pending navigation', 'choice', 'committed record', 'new retry'])(
  'discards retired-target resolution after %s supersedes the request',
  async (event) => {
    const retired = conversation({
      conversationId: 'saved',
      endpoint: EModelEndpoint.google,
      model: 'saved-model',
      spec: 'saved-spec',
    });
    const recovered = { ...retired, endpoint: EModelEndpoint.openAI, model: 'recovered' };
    const late = deferred<typeof recovered>();
    const load = jest
      .spyOn(dataService, 'getConversationById')
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce({ ...retired, targetResolutionFailed: true });
    const { result, client } = setup(retired, undefined, Infinity);
    client.setQueryData([QueryKeys.conversation, 'saved'], retired);
    await waitFor(() => expect(result.current.target.failed).toBe(true));
    act(() => result.current.target.retry());
    if (event === 'navigation') {
      act(() => result.current.setValue({ ...retired, conversationId: 'next' }));
    } else if (event === 'pending navigation') {
      const store = getDefaultStore();
      store.set(navigationGenerationAtom, (generation) => generation + 1);
    } else if (event === 'choice') {
      act(() => result.current.setValue({ ...retired, model: 'picked' }));
    } else if (event === 'committed record') {
      act(() =>
        client.setQueryData([QueryKeys.conversation, 'saved'], { ...retired, model: 'committed' }),
      );
    } else {
      await act(async () => result.current.target.retry());
    }
    await act(async () => late.resolve(recovered));
    expect(result.current.value?.endpoint).toBe(EModelEndpoint.google);
    expect(client.getQueryData([QueryKeys.conversation, 'saved'])).toMatchObject({
      endpoint: EModelEndpoint.google,
    });
    expect(load).toHaveBeenCalledTimes(event === 'new retry' ? 2 : 1);
  },
);

it('makes an explicit model ready without any catalog requests', async () => {
  const { result, client } = setup(conversation({ model: 'configured-model', spec: 'my-spec' }));
  await waitFor(() => expect(result.current.target.ready).toBe(true));
  expect(isTargetReady(client, result.current.value)).toBe(true);
  expect(dataService.getModels).not.toHaveBeenCalled();
  expect(dataService.listAgents).not.toHaveBeenCalled();
});

it('only discovers the selected endpoint when a model is genuinely missing', async () => {
  const response = deferred<TModelsConfig>();
  jest.spyOn(dataService, 'getModels').mockReturnValue(response.promise);
  const { result } = setup(conversation());
  await waitFor(() => expect(dataService.getModels).toHaveBeenCalledWith(EModelEndpoint.openAI));
  expect(result.current.target.ready).toBe(false);
  await act(async () => response.resolve({ openAI: ['first-model'] }));
  await waitFor(() => expect(result.current.value?.model).toBe('first-model'));
  expect(result.current.target.ready).toBe(true);
});

it('does not let a delayed model response overwrite a newer selection', async () => {
  const response = deferred<TModelsConfig>();
  jest.spyOn(dataService, 'getModels').mockReturnValue(response.promise);
  const { result } = setup(conversation());
  await waitFor(() => expect(dataService.getModels).toHaveBeenCalled());
  act(() => result.current.setValue(conversation({ model: 'chosen-while-loading' })));
  await act(async () => response.resolve({ openAI: ['old-default'] }));
  expect(result.current.value?.model).toBe('chosen-while-loading');
});

it('resolves a saved agent directly while its catalog never settles', async () => {
  const response = deferred<Agent>();
  jest.spyOn(dataService, 'getAgentById').mockReturnValue(response.promise);
  const { result, client } = setup(
    conversation({ endpoint: EModelEndpoint.agents, agent_id: 'agent_one' }),
  );
  expect(isTargetReady(client, result.current.value)).toBe(false);
  await act(async () => response.resolve({ id: 'agent_one', name: 'Selected' } as Agent));
  await waitFor(() => expect(result.current.target.ready).toBe(true));
  expect(isTargetReady(client, result.current.value)).toBe(true);
  expect(dataService.listAgents).not.toHaveBeenCalled();
});

it('fails a choice the role may not make, without asking for agents, until it may', async () => {
  const role = (canUse: boolean) =>
    ({ permissions: { [PermissionTypes.AGENTS]: { [Permissions.USE]: canUse } } }) as TRole;
  const load = jest.spyOn(dataService, 'getRole').mockResolvedValue(role(false));
  const list = jest
    .spyOn(dataService, 'listAgents')
    .mockResolvedValue({ data: [{ id: 'agent_one' }] } as Awaited<
      ReturnType<typeof dataService.listAgents>
    >);
  const { result } = setup(
    conversation({ endpoint: EModelEndpoint.agents }),
    undefined,
    0,
    undefined,
    ServerRole,
  );
  await waitFor(() => expect(load).toHaveBeenCalled());
  await waitFor(() => expect(result.current.target.failed).toBe(true));
  expect(result.current.target.pending).toBe(false);
  await act(async () => result.current.target.retry());
  expect(list).not.toHaveBeenCalled();

  load.mockResolvedValue(role(true));
  await act(async () => result.current.target.retry());
  await waitFor(() => expect(result.current.value?.agent_id).toBe('agent_one'));
});

it('keeps a denied agent selected and allows retry without opening another conversation', async () => {
  const getAgent = jest
    .spyOn(dataService, 'getAgentById')
    .mockRejectedValueOnce(Object.assign(new Error('denied'), { status: 403 }));
  const { result } = setup(
    conversation({ endpoint: EModelEndpoint.agents, agent_id: 'agent_one' }),
  );
  await waitFor(() => expect(result.current.target.failed).toBe(true));
  expect(result.current.value?.agent_id).toBe('agent_one');
  expect(result.current.target.ready).toBe(false);
  expect(result.current.target.denied).toBe(true);
  expect(result.current.target.missing).toBe(false);
  getAgent.mockResolvedValue({ id: 'agent_one' } as Agent);
  act(() => result.current.target.retry());
  await waitFor(() => expect(result.current.target.ready).toBe(true));
  expect(result.current.target.denied).toBe(false);
});

it('does not replace a remembered agent missing from a partial catalog', async () => {
  jest.spyOn(dataService, 'getAgentById').mockResolvedValue({ id: 'agent_remembered' } as Agent);
  const { result, client } = setup(
    conversation({ endpoint: EModelEndpoint.agents, agent_id: 'agent_remembered' }),
  );
  client.setQueryData([QueryKeys.agents], { data: [{ id: 'agent_first' }] });
  await waitFor(() => expect(result.current.target.ready).toBe(true));
  expect(result.current.value?.agent_id).toBe('agent_remembered');
  expect(dataService.listAgents).not.toHaveBeenCalled();
});

it('keeps a missing remembered agent selected rather than using a catalog fallback', async () => {
  jest
    .spyOn(dataService, 'getAgentById')
    .mockRejectedValue(Object.assign(new Error('missing'), { status: 404 }));
  const { result } = setup(
    conversation({ endpoint: EModelEndpoint.agents, agent_id: 'agent_missing' }),
  );
  await waitFor(() => expect(result.current.target.failed).toBe(true));
  expect(result.current.value?.agent_id).toBe('agent_missing');
  expect(result.current.target.denied).toBe(false);
  expect(result.current.target.missing).toBe(true);
  expect(dataService.listAgents).not.toHaveBeenCalled();
});

it('names neither a refusal nor a missing agent when the agent fails for another reason', async () => {
  jest
    .spyOn(dataService, 'getAgentById')
    .mockRejectedValue(Object.assign(new Error('bad request'), { status: 400 }));
  const { result } = setup(
    conversation({ endpoint: EModelEndpoint.agents, agent_id: 'agent_unreadable' }),
  );
  await waitFor(() => expect(result.current.target.failed).toBe(true));
  expect(result.current.target.denied).toBe(false);
  expect(result.current.target.missing).toBe(false);
});

it('retries a successfully loaded catalog when the selected endpoint is absent', async () => {
  const endpoints = jest.spyOn(dataService, 'getAIEndpoints');
  const { result, client } = setup(conversation({ model: 'configured-model' }));
  await waitFor(() => expect(result.current.target.ready).toBe(true));
  act(() => client.setQueryData([QueryKeys.endpoints], {}));
  await waitFor(() => expect(result.current.target.failed).toBe(true));
  const calls = endpoints.mock.calls.length;
  act(() => result.current.target.retry());
  await waitFor(() => expect(endpoints.mock.calls.length).toBeGreaterThan(calls));
  await waitFor(() => expect(result.current.target.ready).toBe(true));
  expect(result.current.value?.model).toBe('configured-model');
});

it.each(['assistants', 'azureAssistants'] as const)(
  'keeps saved %s chats unsendable',
  (endpoint) => {
    const record = conversation({ conversationId: 'saved', endpoint, model: 'saved-model' });
    const { result, client } = setup(record, { [endpoint]: { order: 0 } });

    expect(result.current.target.ready).toBe(false);
    expect(result.current.target.failed).toBe(true);
    expect(isTargetReady(client, record)).toBe(false);
    act(() => result.current.target.retry());
    expect(result.current.value).toBe(record);
  },
);
