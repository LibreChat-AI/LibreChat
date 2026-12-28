import type { Response } from 'express';
import {
  AccountFilesError,
  sendAccountDeletionFailure,
  describeAccountDeletionFailure,
} from './files';

const early = '2026-12-27T10:00:00.000Z';
const late = '2026-12-28T10:00:00.000Z';
const file = (id: number, until?: string, locked = true) => ({
  file_id: `id-${id}`,
  filename: `name-${id}.csv`,
  locked,
  until,
});

function respond(error: unknown) {
  const json = jest.fn();
  const status = jest.fn(() => ({ json }));
  sendAccountDeletionFailure({ status } as unknown as Response, error);
  return { status: status.mock.calls[0], body: json.mock.calls[0][0] };
}

it('names the files to their owner, with the time when every lock ends', () => {
  expect(respond(new AccountFilesError([file(1, late), file(2, early)]))).toEqual({
    status: [409],
    body: {
      message: 'Something went wrong.',
      code: 'ACCOUNT_FILES_LOCKED',
      count: 2,
      filenames: ['name-1.csv', 'name-2.csv'],
      until: late,
    },
  });
});

it('gives no time when one lock does not end on its own', () => {
  const { body } = respond(new AccountFilesError([file(1, late), file(2)]));
  expect(body.code).toBe('ACCOUNT_FILES_LOCKED');
  expect(body.until).toBeUndefined();
});

it('reports a failed deletion when any file is not merely locked', () => {
  const { status, body } = respond(
    new AccountFilesError([file(1, late), file(2, undefined, false)]),
  );
  expect(status).toEqual([500]);
  expect(body).toMatchObject({ code: 'ACCOUNT_FILES_NOT_DELETED', count: 2 });
  expect(body.until).toBeUndefined();
});

it('tells the operator, not the browser, what keeps a file from being deleted', () => {
  const error = new AccountFilesError([
    { ...file(1, undefined, false), reason: 'Set fileConfig.retainedFileCleanup' },
    file(2, late),
  ]);
  const { status, body } = respond(error);
  expect(status).toEqual([500]);
  expect(body).toMatchObject({
    code: 'ACCOUNT_FILES_BLOCKED',
    count: 1,
    filenames: ['name-1.csv'],
  });
  expect(JSON.stringify(body)).not.toContain('fileConfig');
  expect(describeAccountDeletionFailure(error)).toContain('Set fileConfig.retainedFileCleanup');
});

it('lists a few files and counts all of them', () => {
  const error = new AccountFilesError(Array.from({ length: 8 }, (_, id) => file(id)));
  expect(error.toOwnerFailure()).toMatchObject({ count: 8 });
  expect(error.toOwnerFailure().filenames).toHaveLength(5);
  expect(error.toOperatorFailure().fileIds).toHaveLength(5);
});

it('keeps file names out of everything but the answer to the owner', () => {
  const error = new AccountFilesError([file(1)]);
  const shown = [
    error.message,
    error.stack,
    JSON.stringify(error),
    JSON.stringify({ ...error }),
    JSON.stringify(error.toOperatorFailure()),
    describeAccountDeletionFailure(error),
  ].join('\n');
  expect(shown).toContain('id-1');
  expect(shown).not.toContain('name-1');
});

it('says nothing about other failures', () => {
  expect(respond(new Error('private database detail'))).toEqual({
    status: [500],
    body: { message: 'Something went wrong.' },
  });
  expect(describeAccountDeletionFailure(new Error('private database detail'))).toBe(
    'Account deletion failed; retry before considering the account erased.',
  );
});
