import type { TFile } from 'librechat-data-provider';

/**
 * Whose library a project file is in. A symbol, so that nothing that came in as JSON, from a
 * request or from a stored agent, can claim it: only the server sets it, on files it resolved from
 * a project the user was just let into. File search and embedding then act in that person's
 * namespace for this one file. A file without the mark stays in the caller's own.
 */
const PROJECT_FILE_OWNER: unique symbol = Symbol('projectFileOwner');

interface MarkedFile {
  [PROJECT_FILE_OWNER]?: string;
}

/** Marks the record itself: embedding it later in the turn is recorded on that same object. */
export function markProjectFile(file: TFile): TFile {
  const marked: TFile & MarkedFile = file;
  marked[PROJECT_FILE_OWNER] = file.user;
  return file;
}

export function getProjectFileOwner(file: object): string | undefined {
  if (!(PROJECT_FILE_OWNER in file)) {
    return undefined;
  }
  const owner = file[PROJECT_FILE_OWNER];
  return typeof owner === 'string' ? owner : undefined;
}
