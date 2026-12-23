import {
  ContentTypes,
  READ_ARTIFACT,
  CREATE_ARTIFACT,
  UPDATE_ARTIFACT,
  isArtifactLocked,
  parseLockedOutcome,
  parseArtifactResult,
  resolveDisplayToolCall,
} from 'librechat-data-provider';
import type {
  PartMetadata,
  ArtifactResult,
  TArtifactKind,
  StoredContentPart,
} from 'librechat-data-provider';
import { parseJsonField, parseJsonFieldOccurrences } from './parseJsonField';

/** An artifact of the library, at the version that a call published. */
export type LibraryArtifact = {
  artifactId: string;
  version: number;
  kind: TArtifactKind;
  title: string;
};

/** What a writer's output says. */
export type PublishedArtifact = LibraryArtifact & {
  /** How many problems were found when the version was displayed to the person. */
  problems?: number;
  /** It is saved, and its call has not answered: it waits to learn how the version displays. */
  isPending?: boolean;
  /** The call has only read it. It can be opened, and it does not open by itself. */
  isRead?: boolean;
  /** The tools that its page may call, so that the person sees what an agent has declared. */
  live?: ArtifactResult['live'];
};

/** An artifact of a shared chat that was not shared with it. */
export type LockedArtifact = Pick<ArtifactResult, 'version' | 'kind' | 'title'>;

/** What a call does to one file: gives it whole, replaces text in it, or removes it. */
export type ArtifactFileChange = {
  path: string;
  content?: string;
  edits?: { oldText: string; newText: string }[];
  isRemoved?: true;
};

export type ArtifactChangeArgs = string | Record<string, unknown> | undefined;

const WRITERS: ReadonlySet<string> = new Set([CREATE_ARTIFACT, UPDATE_ARTIFACT]);

export const isArtifactWriter = (name: string | undefined): boolean =>
  name !== undefined && WRITERS.has(name);

const isKind = (value: string): value is TArtifactKind =>
  value === 'html' || value === 'react' || value === 'document' || value === 'diagram';

/** The artifact that an output says it published or read, or nothing when there is none. */
export function parsePublished(output: string | null | undefined): PublishedArtifact | undefined {
  const result = parseArtifactResult(output);
  return result?.artifactId === undefined
    ? undefined
    : { ...result, artifactId: result.artifactId };
}

/** What is left to see of an artifact that was not shared with the chat. */
export const parseLocked = (output: string | null | undefined): LockedArtifact | undefined =>
  isArtifactLocked(output) ? parseArtifactResult(output) : undefined;

export type ArtifactLineKey =
  | 'com_ui_exhibit_created'
  | 'com_ui_exhibit_creating'
  | 'com_ui_exhibit_updated'
  | 'com_ui_exhibit_updating';

/**
 * The line that says what a writer did or is doing, and to which artifact. The title comes from
 * the output or else from the arguments, where it can be read while the files still arrive. An
 * update names its artifact by id alone, so there it is missing until the call returns.
 */
export function artifactLine(
  name: string | undefined,
  args: ArtifactChangeArgs,
  output: string | null | undefined,
): { key: ArtifactLineKey; title?: string } {
  const published = parseArtifactResult(output);
  const title = published?.title || parseJsonField(args, 'title') || undefined;
  if (name === CREATE_ARTIFACT) {
    return { key: published ? 'com_ui_exhibit_created' : 'com_ui_exhibit_creating', title };
  }
  return { key: published ? 'com_ui_exhibit_updated' : 'com_ui_exhibit_updating', title };
}

const REFUSED = /^\{"saved":false,/;
const REFUSED_CODE = /"error":\{"code":"(\w+)"/;

/** An answer that does not say whether the change was saved, such as after a lost connection. */
const UNKNOWN = /^\{"error":\{/;
/** Stands for every answer of that kind. */
export const UNKNOWN_OUTCOME = 'unavailable';

/**
 * Why a writer did not report a saved version. The writers answer with an ordinary result then,
 * not with a failed call. Empty when all that is known is that it was not saved.
 */
export function parseRefusal(output: string | null | undefined): string | undefined {
  if (!output) {
    return undefined;
  }
  const outcome = parseLockedOutcome(output);
  if (UNKNOWN.test(output) || outcome === 'unknown') {
    return UNKNOWN_OUTCOME;
  }
  if (outcome === 'failed') {
    return '';
  }
  return REFUSED.test(output) ? (output.match(REFUSED_CODE)?.[1] ?? '') : undefined;
}

/** What calls have saved before they answered, by the id of the call. */
export type SavedArtifacts = Readonly<Record<string, LibraryArtifact>>;

/** What one writer published: what its answer says, or what it had saved when there is none. */
export function publishedBy(
  call: { id?: string; output?: string | null },
  saved: SavedArtifacts = {},
): PublishedArtifact | undefined {
  const published = parsePublished(call.output);
  const refusal = parseRefusal(call.output);
  if (published || (refusal !== undefined && refusal !== UNKNOWN_OUTCOME)) {
    return published;
  }
  const early = call.id ? saved[call.id] : undefined;
  return early && { ...early, isPending: !call.output };
}

/** The call that a part holds, if it is one that publishes or reads an artifact. */
function artifactCallOf(part: StoredContentPart | undefined) {
  const call = part?.type === ContentTypes.TOOL_CALL ? part[ContentTypes.TOOL_CALL] : undefined;
  if (!call || !('name' in call)) {
    return undefined;
  }
  const display = resolveDisplayToolCall(call);
  return isArtifactWriter(display.name) || display.name === READ_ARTIFACT ? display : undefined;
}

function writerOf(part: StoredContentPart | undefined) {
  const call = artifactCallOf(part);
  return call && call.name !== READ_ARTIFACT ? call : undefined;
}

/** Whether these parts can have left an artifact to open. */
export const hasArtifactCall = (parts: ReadonlyArray<StoredContentPart | undefined>): boolean =>
  parts.some((part) => artifactCallOf(part) !== undefined);

/** What one call has read. */
export function readBy(output: string | null | undefined): PublishedArtifact | undefined {
  const artifact = parsePublished(output);
  return artifact && { ...artifact, isRead: true };
}

/** What these calls published or read, each artifact once, at its newest version. */
export function openableArtifacts(
  parts: ReadonlyArray<StoredContentPart | undefined>,
  saved: SavedArtifacts = {},
): PublishedArtifact[] {
  const found = new Map<string, PublishedArtifact>();
  for (const part of parts) {
    const call = artifactCallOf(part);
    if (!call) {
      continue;
    }
    const output = 'output' in call ? call.output : undefined;
    const artifact =
      call.name === READ_ARTIFACT ? readBy(output) : publishedBy({ id: call.id, output }, saved);
    const before = artifact && found.get(artifact.artifactId);
    /** A version that was written in this reply stays so when it is read after that. */
    const isNewer =
      !before ||
      (artifact.isRead ? artifact.version > before.version : artifact.version >= before.version);
    if (artifact && isNewer) {
      found.set(artifact.artifactId, artifact);
    }
  }
  return Array.from(found.values());
}

/**
 * What these calls left of artifacts that were not shared with the chat, at their newest version.
 * Their ids stay on the server, so two with the same title and kind are taken for one.
 */
export function lockedArtifacts(
  parts: ReadonlyArray<StoredContentPart | undefined>,
): LockedArtifact[] {
  const found = new Map<string, LockedArtifact>();
  for (const part of parts) {
    const call = artifactCallOf(part);
    const artifact = call && 'output' in call ? parseLocked(call.output) : undefined;
    if (!artifact) {
      continue;
    }
    const key = `${artifact.kind} ${artifact.title}`;
    if (artifact.version >= (found.get(key)?.version ?? 0)) {
      found.set(key, artifact);
    }
  }
  return Array.from(found.values());
}

/** A writer that is at work. `args` is what has arrived of its arguments. */
export type ArtifactWriting = {
  callId: string;
  args: string;
  /** What a new artifact will be, once the call has said so. */
  kind?: TArtifactKind;
  /** The artifact that gets a new version. Missing for one that is new. */
  artifactId?: string;
};

/** The small fields of a call come before its files, so they need not be looked for in those. */
const HEAD_LENGTH = 4_000;

/** What a writer is at, or nothing when it has answered, was ended, or has not begun to write. */
export function writingOf(call: {
  id?: string;
  name?: string;
  args?: ArtifactChangeArgs;
  output?: string | null;
  runStepStatus?: PartMetadata['runStepStatus'];
}): ArtifactWriting | undefined {
  if (!call.id || !call.args || call.output || call.runStepStatus != null) {
    return undefined;
  }
  const args = typeof call.args === 'string' ? call.args : JSON.stringify(call.args);
  const head = args.slice(0, HEAD_LENGTH);
  if (call.name === UPDATE_ARTIFACT) {
    return { callId: call.id, args, artifactId: parseJsonField(head, 'artifact_id') };
  }
  const kind = parseJsonField(head, 'kind');
  return { callId: call.id, args, kind: isKind(kind) ? kind : undefined };
}

/** The writers among these calls that are at work. */
export function writingArtifacts(
  parts: ReadonlyArray<StoredContentPart | undefined>,
): ArtifactWriting[] {
  const found: ArtifactWriting[] = [];
  for (const part of parts) {
    const call = writerOf(part);
    if (!call || !('args' in call)) {
      continue;
    }
    const writing = writingOf(call);
    if (writing) {
      found.push(writing);
    }
  }
  return found;
}

/** A new artifact as far as it has been written: its details and the file that it opens with. */
export type ArtifactDraft = {
  title?: string;
  kind?: TArtifactKind;
  path?: string;
  content: string;
};

const PAGE = /\.html?$/i;

/** Reads the arguments of a call that creates an artifact, which may still be arriving. */
export function parseDraft(args: string): ArtifactDraft {
  const head = args.slice(0, HEAD_LENGTH);
  const kind = parseJsonField(head, 'kind');
  const entry = parseJsonField(head, 'entry');
  const files = parseFileChanges(args);
  /** Its files are shown as text, so the one being written is the one to look at. */
  if (kind === 'react') {
    const { path, content = '' } = files[files.length - 1] ?? {};
    return { title: parseJsonField(head, 'title') || undefined, kind, path, content };
  }
  /** The same choice as when it is saved, except that the files after this one are not known. */
  const isFirst = ({ path }: ArtifactFileChange): boolean => {
    if (entry) {
      return path === entry;
    }
    return kind !== 'html' || PAGE.test(path);
  };
  const file =
    (!entry && kind === 'html' && files.find(({ path }) => path === 'index.html')) ||
    files.find(isFirst);
  return {
    title: parseJsonField(head, 'title') || undefined,
    kind: isKind(kind) ? kind : undefined,
    path: file?.path,
    content: file?.content ?? '',
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const records = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];
const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

function parseArgs(args: ArtifactChangeArgs): Record<string, unknown> | undefined {
  if (typeof args !== 'string') {
    return args;
  }
  try {
    const parsed: unknown = JSON.parse(args);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The changes a call asks for, by file. Arguments that are still arriving are read as far as they go. */
export function parseFileChanges(args: ArtifactChangeArgs): ArtifactFileChange[] {
  const parsed = parseArgs(args);
  if (parsed) {
    const edited = new Map<string, { oldText: string; newText: string }[]>();
    for (const { path, old_text, new_text } of records(parsed.edits)) {
      const edits = edited.get(textOf(path)) ?? [];
      edits.push({ oldText: textOf(old_text), newText: textOf(new_text) });
      edited.set(textOf(path), edits);
    }
    const removed = Array.isArray(parsed.remove) ? parsed.remove.map(textOf).filter(Boolean) : [];
    return [
      ...records(parsed.files).map(({ path, content }) => ({
        path: textOf(path),
        content: textOf(content),
      })),
      ...Array.from(edited, ([path, edits]) => ({ path, edits })),
      ...removed.map<ArtifactFileChange>((path) => ({ path, isRemoved: true })),
    ];
  }
  const paths = parseJsonFieldOccurrences(args, 'path');
  const added = parseJsonFieldOccurrences(args, 'new_text');
  if (added.length > 0) {
    const removed = parseJsonFieldOccurrences(args, 'old_text');
    const edits = added.map((newText, index) => ({ oldText: removed[index] ?? '', newText }));
    return [{ path: paths[paths.length - 1] ?? '', edits }];
  }
  return parseJsonFieldOccurrences(args, 'content').map((content, index) => ({
    path: paths[index] ?? '',
    content,
  }));
}
