import type { FileClaims } from '@librechat/data-schemas';
import { findFileLocks } from './locks';

const now = new Date('2026-12-27T12:00:00Z');
const hour = 3_600_000;
const query = { userId: 'user', tenantId: 'tenant', fileIds: ['file'] };
const upload = (token: string, hoursAgo: number, answered?: true) => ({
  token,
  namespace: 'agent-1',
  startedAt: new Date(now.getTime() - hoursAgo * hour),
  ...(answered && { answered }),
});

function setup(storageOperations: FileClaims['storageOperations']) {
  return {
    getClaimedFiles: jest.fn(async () => [{ file_id: 'file', storageOperations }]),
    logger: { error: jest.fn() },
  };
}

it('names the time at which the last unanswered search upload counts as finished', async () => {
  const deps = setup({
    provisioning: ['a', 'b', 'c'],
    // 'gone' was released by an older version, which leaves its description behind.
    searchUploads: [upload('a', 5), upload('b', 2), upload('c', 0, true), upload('gone', 0)],
  });
  await expect(findFileLocks(query, deps, now)).resolves.toEqual([
    { file_id: 'file', until: '2026-12-28T10:00:00.000Z' },
  ]);
  await expect(findFileLocks({ ...query, settleHours: 3 }, deps, now)).resolves.toEqual([
    { file_id: 'file', until: '2026-12-27T13:00:00.000Z' },
  ]);
  expect(deps.getClaimedFiles).toHaveBeenCalledWith(query);
});

it.each([
  ['written by an older version', { provisioning: ['old'] }],
  [
    'of a code upload next to a search upload',
    { provisioning: ['old', 'a'], searchUploads: [upload('a', 1)] },
  ],
])('gives no time for a claim %s', async (_name, storageOperations) => {
  await expect(findFileLocks(query, setup(storageOperations), now)).resolves.toEqual([
    { file_id: 'file' },
  ]);
});

it('does not call a file locked when its search upload has finished', async () => {
  const deps = setup({
    provisioning: ['a', 'b'],
    searchUploads: [upload('a', 1, true), upload('b', 25)],
  });
  await expect(findFileLocks(query, deps, now)).resolves.toEqual([]);
});

it('reports no locks when the lookup fails, and skips it without files', async () => {
  const deps = setup(undefined);
  deps.getClaimedFiles.mockRejectedValueOnce(new Error('private database detail'));
  await expect(findFileLocks(query, deps, now)).resolves.toEqual([]);
  expect(JSON.stringify(deps.logger.error.mock.calls)).not.toContain('private database detail');
  await expect(findFileLocks({ ...query, fileIds: [] }, deps, now)).resolves.toEqual([]);
  expect(deps.getClaimedFiles).toHaveBeenCalledTimes(1);
});
