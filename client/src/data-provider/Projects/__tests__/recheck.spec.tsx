import { AxiosError, AxiosHeaders } from 'axios';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { dataService, QueryKeys, ResourceType } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import useProjectRecheck from '../recheck';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, getProjectById: jest.fn() } };
});

const refused = (status: number) =>
  new AxiosError('refused', undefined, undefined, undefined, {
    status,
    statusText: '',
    data: {},
    headers: {},
    config: { headers: new AxiosHeaders() },
  });

function setup() {
  const client = new QueryClient();
  const load = jest.mocked(dataService.getProjectById).mockResolvedValue({
    _id: 'p-1',
    name: 'Alpha',
    createdAt: '',
    updatedAt: '',
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  renderHook(() => useProjectRecheck('p-1'), { wrapper });
  const members = (status: number, type = ResourceType.PROJECT, id = 'p-1') =>
    void client
      .fetchQuery(
        [QueryKeys.resourcePermissions, type, id],
        () => Promise.reject(refused(status)),
        {
          retry: 3,
          retryDelay: 60_000,
        },
      )
      .catch(() => undefined);
  return { client, load, members };
}

describe('useProjectRecheck', () => {
  beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => undefined));

  it('asks for the project again on the first refusal of its member list', async () => {
    const { load, members } = setup();
    members(403);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  });

  it.each([
    ['a server failure', 500, ResourceType.PROJECT, 'p-1'],
    ['another project', 403, ResourceType.PROJECT, 'p-2'],
    ['an agent', 403, ResourceType.AGENT, 'p-1'],
  ])('ignores %s', async (_name, status, type, id) => {
    const { client, load, members } = setup();
    members(status, type, id);
    await waitFor(() =>
      expect(
        client.getQueryState([QueryKeys.resourcePermissions, type, id])?.fetchFailureCount,
      ).toBe(1),
    );
    expect(load).not.toHaveBeenCalled();
  });

  it('asks again when saving the members is refused', async () => {
    const { client, load } = setup();
    const mutation = client.getMutationCache().build<unknown, unknown, unknown, unknown>(client, {
      mutationFn: () => Promise.reject(refused(403)),
      variables: { resourceType: ResourceType.PROJECT, resourceId: 'p-1' },
    });
    await mutation.execute().catch(() => undefined);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  });
});
