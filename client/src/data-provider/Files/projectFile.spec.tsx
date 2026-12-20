import React from 'react';
import { dataService } from 'librechat-data-provider';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useFilePreviewBlob } from './queries';

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: { getFileDownload: jest.fn(), getProjectFile: jest.fn() },
}));
jest.mock('~/store', () => ({}));
jest.mock('~/utils', () => ({}));
jest.mock('~/common', () => ({}));

const own = jest.mocked(dataService.getFileDownload);
const project = jest.mocked(dataService.getProjectFile);
const bytes = new Blob(['bytes']);

async function open(projectId?: string) {
  const client = new QueryClient({
    logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
  });
  const wrapper = ({ children }: React.PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useFilePreviewBlob('me', 'f1', undefined, projectId), {
    wrapper,
  });
  let answer!: Awaited<ReturnType<typeof result.current.refetch>>;
  await act(async () => {
    answer = await result.current.refetch();
  });
  return answer;
}

describe('a file of the chat project', () => {
  beforeEach(() => {
    own.mockReset();
    project.mockReset().mockResolvedValue({ data: bytes } as never);
  });

  it.each([403, 404])('opens through the project when the own route answers %s', async (status) => {
    own.mockRejectedValue({ status });
    expect((await open('p1')).data).toBe(bytes);
    expect(project).toHaveBeenCalledWith('p1', 'f1');
  });

  it('does not ask the project for a file of one’s own', async () => {
    own.mockResolvedValue({ data: bytes } as never);
    expect((await open('p1')).data).toBe(bytes);
    expect(project).not.toHaveBeenCalled();
  });

  it.each([
    ['outside a project', undefined, 403],
    ['when the server fails', 'p1', 500],
  ])('stays an error %s', async (_label, projectId, status) => {
    own.mockRejectedValue({ status });
    expect((await open(projectId)).isError).toBe(true);
    expect(project).not.toHaveBeenCalled();
  });
});
