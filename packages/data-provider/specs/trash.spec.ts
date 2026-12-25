import request from '../src/request';
import { moveFilesToTrash, restoreTrashedFiles } from '../src/data-service';

afterEach(() => jest.restoreAllMocks());

it.each([moveFilesToTrash, restoreTrashedFiles])(
  'honors a smaller server batch limit and preserves partial results',
  async (change) => {
    const post = jest.spyOn(request, 'post');
    post.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 413, data: { maxFiles: 2 } },
    });
    post.mockResolvedValueOnce({ changed: ['a'], failed: ['b'] });
    post.mockRejectedValueOnce(new Error('Unavailable'));
    await expect(change(['a', 'b', 'c'])).resolves.toEqual({ changed: ['a'], failed: ['b', 'c'] });
    expect(post.mock.calls.map(([, data]) => data.fileIds)).toEqual([
      ['a', 'b', 'c'],
      ['a', 'b'],
      ['c'],
    ]);
  },
);
