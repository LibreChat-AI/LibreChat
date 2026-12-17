import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { dataService, QueryKeys } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { useUpdateProjectMutation } from '../mutations';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, updateProject: jest.fn() } };
});

it('invalidates the submitted project after a bodyless success without replacing its cache', async () => {
  const client = new QueryClient();
  const key = [QueryKeys.project, 'project-1'];
  const previous = { _id: 'project-1', name: 'Previous name' };
  client.setQueryData(key, previous);
  jest.mocked(dataService.updateProject).mockResolvedValue(undefined as never);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(useUpdateProjectMutation, { wrapper });

  await act(async () => {
    await result.current.mutateAsync({ projectId: 'project-1', name: 'New name' });
  });

  expect(client.getQueryData(key)).toEqual(previous);
  expect(client.getQueryState(key)?.isInvalidated).toBe(true);
});
