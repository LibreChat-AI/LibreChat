import type { AccountFilesFailure } from 'librechat-data-provider';
import type { Response } from 'express';

/** Enough to recognize the files without turning an error into a file list. */
const MAX_LISTED = 5;

export type OperatorFilesFailure = Omit<AccountFilesFailure, 'filenames'> & { fileIds: string[] };

export type KeptFile = {
  file_id: string;
  filename?: string;
  locked: boolean;
  until?: string;
  /** Set when this server is not set up to delete the file. For operators only. */
  reason?: string;
};

/**
 * Account deletion stopped because files could not be removed. Its message carries ids only,
 * because it reaches logs; names leave through `toOwnerFailure` alone.
 */
export class AccountFilesError extends Error {
  readonly code: AccountFilesFailure['code'];
  readonly count: number;
  readonly fileIds: string[];
  readonly until?: string;
  readonly reasons: string[];
  readonly #filenames: string[];

  constructor(files: KeptFile[]) {
    /* A file the server is not set up to delete needs an administrator, so those are named
     * on their own: a lock beside them would read as part of the same problem. */
    const blocked = files.filter((file) => file.reason != null);
    const kept = blocked.length > 0 ? blocked : files;
    const locked = blocked.length === 0 && kept.every((file) => file.locked);
    const fileIds = kept.slice(0, MAX_LISTED).map(({ file_id }) => file_id);
    super(
      `Account deletion stopped: ${kept.length} file(s) ${locked ? 'locked by an upload' : 'not deleted'} (${fileIds.join(', ')}${kept.length > MAX_LISTED ? ', ...' : ''})`,
    );
    this.name = 'AccountFilesError';
    this.reasons = [...new Set(blocked.flatMap(({ reason }) => reason || []))];
    if (blocked.length > 0) this.code = 'ACCOUNT_FILES_BLOCKED';
    else this.code = locked ? 'ACCOUNT_FILES_LOCKED' : 'ACCOUNT_FILES_NOT_DELETED';
    this.count = kept.length;
    this.fileIds = fileIds;
    this.#filenames = kept.flatMap(({ filename }) => filename || []).slice(0, MAX_LISTED);
    const times = kept.flatMap(({ until }) => until ?? []);
    if (locked && times.length === kept.length) this.until = times.sort()[times.length - 1];
  }

  /** For the account's owner only: the one answer that names the files. */
  toOwnerFailure(): AccountFilesFailure {
    return {
      code: this.code,
      count: this.count,
      filenames: this.#filenames,
      ...(this.until && { until: this.until }),
    };
  }

  toOperatorFailure(): OperatorFilesFailure {
    const { code, count, fileIds, until } = this;
    return { code, count, fileIds, ...(until && { until }) };
  }

  /** A lock is a conflict the person can wait out; anything else is a failed deletion. */
  get status(): 409 | 500 {
    return this.code === 'ACCOUNT_FILES_LOCKED' ? 409 : 500;
  }
}

/** Answers a person whose own account could not be deleted. */
export function sendAccountDeletionFailure(res: Response, error: unknown): Response {
  const message = 'Something went wrong.';
  if (!(error instanceof AccountFilesError)) return res.status(500).json({ message });
  return res.status(error.status).json({
    message: error.code === 'ACCOUNT_FILES_BLOCKED' ? 'Your account was not deleted.' : message,
    ...error.toOwnerFailure(),
  });
}

/** Tells an operator on the command line why an account was kept, without file names. */
export function describeAccountDeletionFailure(error: unknown): string {
  const retry = 'Account deletion failed; retry before considering the account erased.';
  if (!(error instanceof AccountFilesError)) return retry;
  const next =
    error.code === 'ACCOUNT_FILES_LOCKED' && !error.until
      ? ' If no upload is running, list the locks with: npm run recover-code-uploads -- --user <user id>'
      : '';
  const until = error.until ? ` They can be deleted after ${error.until}.` : '';
  const reasons = error.reasons.map((reason) => `\n- ${reason}`).join('');
  return `${retry}\n${error.message}.${until}${next}${reasons}`;
}
