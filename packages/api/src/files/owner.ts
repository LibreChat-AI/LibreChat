/** The owner's account is being deleted, or is already gone. */
export class FileOwnerDeletedError extends Error {
  readonly code = 'ACCOUNT_DELETION_IN_PROGRESS';
  constructor() {
    super('The account that owns this file is being deleted');
    this.name = 'FileOwnerDeletedError';
  }
}

type OwnedFile = { file_id: string; user: string | { toString(): string } };

/**
 * Records a file only for an account that stays. A request admitted before the account's
 * deletion began can finish after the deletion last looked for files. The owner is therefore
 * checked after the write: either the deletion still finds the record, or this check sees that
 * the account is going and refuses it.
 */
export function createOwnedFileWriter<File extends OwnedFile, Rest extends unknown[], Result>({
  createFile,
  isOwnerActive,
  removeRecord,
}: {
  createFile: (file: File, ...rest: Rest) => Promise<Result>;
  isOwnerActive: (userId: string) => Promise<boolean>;
  /** For callers that delete the stored bytes only when no record exists. */
  removeRecord?: (fileId: string) => Promise<unknown>;
}): (file: File, ...rest: Rest) => Promise<Result> {
  return async (file, ...rest) => {
    const created = await createFile(file, ...rest);
    if (await isOwnerActive(file.user.toString())) return created;
    await removeRecord?.(file.file_id);
    throw new FileOwnerDeletedError();
  };
}
