import type { OversizedFile } from '~/files/code/oversized';

/** A file to copy, named by its place, and the path it gets in the artifact. */
export interface FileReference {
  name: string;
  as?: string;
}

export interface ImportedFile {
  path: string;
  /** Bytes that are text are given as text, as for files that a person sends. */
  content: string | Buffer;
}

export type ImportOrigin = 'attachment' | 'workspace';

export type ImportFaultCode =
  | 'file_not_found'
  | 'file_ambiguous'
  | 'file_too_large'
  | 'version_too_large'
  | 'no_content'
  | 'not_a_file'
  | 'outside_workspace'
  | 'unreadable';

/** Why one file could not be copied. */
export interface ImportFault {
  from: ImportOrigin;
  file: string;
  code: ImportFaultCode;
  limit?: number;
  size?: number;
  /** Files that all have this name, to choose from by id. */
  choices?: { id: string; name: string; size: number }[];
  /** Names of files that could be copied. */
  available?: string[];
}

/** One file that cannot be copied keeps all others from being copied. */
export type ImportResult =
  | { ok: true; files: ImportedFile[] }
  | { ok: false; faults: ImportFault[] };

/** What may be read for one call. `left` counts for all of its files together. */
export interface ImportBudget {
  fileSize: number;
  versionSize: number;
  left: number;
}

/** The sandbox that the agent of a call works in, as its other tools reach it. */
export interface WorkspaceAccess {
  baseUrl: string;
  executionProfile: 'default' | 'stateful';
  sessionId?: string;
  files?: readonly unknown[];
  /** Files that are missing there because of their size. */
  oversized?: readonly OversizedFile[];
  runtimeSessionHint?: string;
}

/** Where the files of one call can come from. Always the chat of the person who is asking. */
export interface ImportScope {
  conversationId?: string;
  /** Files of the message that is being answered, which may not be saved yet. */
  sentFileIds: readonly string[];
  /** Counts only for a chat that is not saved yet. A saved one knows its project. */
  projectId?: string;
  workspace?: WorkspaceAccess;
}
