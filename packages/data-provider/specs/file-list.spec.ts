import type { TFile } from '../src/types/files';
import { FileContext, FileSources } from '../src/types/files';
import { getFilesPage } from '../src/data-service';
import request from '../src/request';

function file(id: string, fields: Partial<TFile> = {}): TFile {
  return {
    file_id: id,
    filename: `${id}.txt`,
    filepath: `/files/${id}`,
    user: 'owner',
    bytes: 1,
    embedded: false,
    object: 'file',
    type: 'text/plain',
    usage: 0,
    ...fields,
  };
}

const url = expect.stringMatching(/\/api\/files$/);

afterEach(() => jest.restoreAllMocks());

it('returns a paged response unchanged without a second request', async () => {
  const page = { files: [file('a')], nextCursor: 'next', total: 2 };
  const get = jest.spyOn(request, 'get').mockResolvedValue(page);
  const signal = new AbortController().signal;

  await expect(getFilesPage({ cursor: 'cursor', limit: 50 }, signal)).resolves.toBe(page);
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith(url, {
    params: { paged: 'true', cursor: 'cursor', limit: 50 },
    signal,
  });
});

it('loads the full legacy list once and filters and sorts it without inventing a cursor', async () => {
  const b = file('b', {
    filename: 'b-report.png',
    context: FileContext.image_generation,
    source: FileSources.local,
    bytes: 3,
  });
  const a = file('a', { originalName: 'a-report.txt', source: FileSources.local, bytes: 5 });
  const other = file('other', { filename: 'report.txt', source: FileSources.s3 });
  const get = jest
    .spyOn(request, 'get')
    .mockResolvedValueOnce([other])
    .mockResolvedValueOnce([b, other, a]);
  const signal = new AbortController().signal;
  const filter = {
    source: FileSources.local,
    search: 'REPORT',
    sortBy: 'filename',
    sortOrder: 'asc',
    limit: 1,
  } as const;

  await expect(getFilesPage(filter, signal)).resolves.toEqual({
    files: [a, b],
    nextCursor: null,
    total: 2,
    facets: {
      sources: [FileSources.local, FileSources.s3],
      contexts: [FileContext.image_generation, null],
    },
  });
  expect(get).toHaveBeenCalledTimes(2);
  expect(get).toHaveBeenNthCalledWith(1, url, { params: { paged: 'true', ...filter }, signal });
  expect(get).toHaveBeenNthCalledWith(2, url, { signal });
});

it('treats missing source and context as unknown on a legacy replica', async () => {
  const a = file('a', { bytes: 3 });
  const b = file('b', { bytes: 9 });
  const c = file('c', { source: FileSources.local, context: FileContext.agents });
  jest.spyOn(request, 'get').mockResolvedValue([a, c, b]);
  await expect(
    getFilesPage({ source: 'unknown', context: FileContext.unknown, sortBy: 'bytes' }),
  ).resolves.toMatchObject({ files: [b, a], total: 2, nextCursor: null });
});

it('leaves an empty legacy list empty without an extra request', async () => {
  const get = jest.spyOn(request, 'get').mockResolvedValue([]);
  await expect(getFilesPage({ limit: 1 })).resolves.toMatchObject({
    files: [],
    total: 0,
    nextCursor: null,
  });
  expect(get).toHaveBeenCalledTimes(1);
});

it('does not append a legacy first page to an in-progress paged list', async () => {
  const get = jest.spyOn(request, 'get').mockResolvedValue([file('a')]);
  await expect(getFilesPage({ cursor: 'next', limit: 50 })).rejects.toThrow(
    'did not honor the paging cursor',
  );
  expect(get).toHaveBeenCalledTimes(1);
});
