import type { FileMethods, IMongoFile } from '@librechat/data-schemas';
import { createScheduleFiles } from './files';
import { SCHEDULE_FILE_HOLD } from './types';

const setup = (stored: string[]) => {
  const getFiles = jest.fn<
    ReturnType<FileMethods['getFiles']>,
    Parameters<FileMethods['getFiles']>
  >(async () => stored.map((file_id) => ({ file_id }) as IMongoFile));
  const extendFilesTTL = jest.fn(async () => 0);
  return { getFiles, extendFilesTTL, files: createScheduleFiles({ getFiles, extendFilesTTL }) };
};

describe('createScheduleFiles', () => {
  it("answers which files are the owner's, from their own alone", async () => {
    const { files, getFiles } = setup(['mine']);
    expect(await files.filterOwnedFileIds(['mine', 'other'], 'user-1')).toEqual(['mine']);
    expect(getFiles.mock.calls[0][0]).toEqual({
      file_id: { $in: ['mine', 'other'] },
      user: 'user-1',
    });
  });

  it('answers none where nothing is stored', async () => {
    const { files, getFiles } = setup([]);
    getFiles.mockResolvedValue(null);
    expect(await files.filterOwnedFileIds(['gone'], 'user-1')).toEqual([]);
  });

  it('holds each file once, for its owner, though the hold changed none of them', async () => {
    const { files, extendFilesTTL } = setup(['a', 'b']);
    await expect(files.markFilesUsed(['a', 'b', 'a'], 'user-1')).resolves.toBeUndefined();
    expect(extendFilesTTL).toHaveBeenCalledWith(['a', 'b'], SCHEDULE_FILE_HOLD, {
      user: 'user-1',
    });
  });

  it('refuses when a file went away after the ownership check', async () => {
    const { files } = setup(['a']);
    await expect(files.markFilesUsed(['a', 'b'], 'user-1')).rejects.toThrow('1/2 files exist');
  });
});
