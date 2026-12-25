import { createHash } from 'node:crypto';
import type {
  ArtifactInputFailure,
  ArtifactFileSource,
  ArtifactFileInput,
  ArtifactContent,
  IArtifactVersion,
  ArtifactLimits,
  ArtifactResult,
  ArtifactOrigin,
  ArtifactEmbed,
  ArtifactBundle,
  IArtifactFile,
  ArtifactKind,
  ArtifactLive,
} from '~/types/exhibit';
import {
  ARTIFACT_LABEL_MAX_LENGTH,
  ARTIFACT_TITLE_MAX_LENGTH,
  ARTIFACT_REASON_MAX_LENGTH,
  ARTIFACT_DESCRIPTION_MAX_LENGTH,
} from '~/schema/exhibit';

const PATH_MAX_LENGTH = 500;

/** Text up to this size is stored in the database. It decides where content lives, nothing visible. */
export const INLINE_CONTENT_MAX_BYTES: number = 64 * 1024;

/** The calls of a page that is live only because of an artifact inside it. */
export const NO_ARTIFACT_CALLS = '{}';

/** Whether one of these may make calls, which makes the page around it a live one as well. */
export const hasLiveEmbed = (embeds: readonly ArtifactEmbed[] = []): boolean =>
  embeds.some(({ live }) => live);

export type AddedFile = Omit<IArtifactFile, 'blobId'> &
  ({ content: ArtifactContent } | Pick<ArtifactFileSource, 'load'>);

export interface Manifest {
  /** Files carried over unchanged from the source version. */
  kept: IArtifactFile[];
  added: AddedFile[];
  entry: string;
  totalSize: number;
  /** What built the built files among these. Without it there are none. */
  toolchain?: string;
  live?: ArtifactLive;
  embeds?: ArtifactEmbed[];
}

type SourceInput = ArtifactFileInput | ArtifactFileSource;
type InputResult<T> = ArtifactResult<T, ArtifactInputFailure>;

const fail = (code: ArtifactInputFailure['code'], path?: string): InputResult<never> => ({
  ok: false,
  error: path === undefined ? { code } : { code, path },
});

/** Relative, slash-separated, free of traversal, backslashes and control characters. */
export function isSafeArtifactPath(path: string): boolean {
  if (path.length === 0 || path.length > PATH_MAX_LENGTH || /[\\\p{Cc}]/u.test(path)) {
    return false;
  }
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

export function parseTitle(title: string): InputResult<string> {
  const value = title.trim();
  if (value.length === 0 || value.length > ARTIFACT_TITLE_MAX_LENGTH) {
    return fail('invalid_title');
  }
  return { ok: true, value };
}

export function parseDescription(description: string): InputResult<string> {
  const value = description.trim();
  return value.length > ARTIFACT_DESCRIPTION_MAX_LENGTH
    ? fail('invalid_description')
    : { ok: true, value };
}

export function parseLabel(label: string): InputResult<string> {
  const value = label.trim();
  if (value.length === 0 || value.length > ARTIFACT_LABEL_MAX_LENGTH) {
    return fail('invalid_label');
  }
  return { ok: true, value };
}

/** A blank reason counts as none. */
export function parseOrigin(
  origin: ArtifactOrigin | undefined,
): InputResult<ArtifactOrigin | undefined> {
  if (origin?.reason === undefined) {
    return { ok: true, value: origin };
  }
  const { reason: text, ...rest } = origin;
  const reason = text.trim();
  if (reason.length > ARTIFACT_REASON_MAX_LENGTH) {
    return fail('invalid_reason');
  }
  return { ok: true, value: reason ? { ...rest, reason } : rest };
}

/** Paths that differ only by case or Unicode form would collide once written to some disks. */
const pathKey = (path: string): string => path.normalize('NFC').toLowerCase();

function resolveEntry(
  paths: Set<string>,
  kind: ArtifactKind,
  requested: string | undefined,
  inherited: string | undefined,
): InputResult<string> {
  if (requested !== undefined) {
    return paths.has(requested)
      ? { ok: true, value: requested }
      : fail('entry_not_found', requested);
  }
  if (inherited !== undefined && paths.has(inherited)) {
    return { ok: true, value: inherited };
  }
  if (kind === 'html' && paths.has('index.html')) {
    return { ok: true, value: 'index.html' };
  }
  if (kind === 'react' && paths.has('App.tsx')) {
    return { ok: true, value: 'App.tsx' };
  }
  const [only] = paths;
  return paths.size === 1 ? { ok: true, value: only } : fail('entry_required');
}

const toAdded = (file: ArtifactFileInput | ArtifactFileSource): AddedFile =>
  'load' in file
    ? file
    : {
        path: file.path,
        content: file.content,
        size: Buffer.byteLength(file.content),
        sha256: createHash('sha256').update(file.content).digest('hex'),
      };

/** Puts the built files next to their sources. They count for the size, not for the number. */
export function addBundle(
  manifest: Manifest,
  { toolchain, files }: Pick<ArtifactBundle, 'toolchain'> & { files: SourceInput[] },
  limits: Pick<ArtifactLimits, 'versionSize'>,
): InputResult<Manifest> {
  const built = files.map((file): AddedFile => ({ ...toAdded(file), built: true }));
  const totalSize = built.reduce((total, { size }) => total + size, manifest.totalSize);
  return totalSize > limits.versionSize
    ? fail('version_too_large')
    : {
        ok: true,
        value: { ...manifest, added: [...manifest.added, ...built], totalSize, toolchain },
      };
}

/**
 * Works out the complete file list of a new version from the version it starts
 * from plus the requested changes. Pure: every rejection happens before a write.
 * Built files stay only while nothing that they were made from has changed.
 */
export function buildManifest(params: {
  kind: ArtifactKind;
  source?: Pick<IArtifactVersion, 'files' | 'entry' | 'toolchain'>;
  files?: SourceInput[];
  remove?: string[];
  entry?: string;
  limits: ArtifactLimits;
}): InputResult<Manifest> {
  const { kind, source, files = [], remove = [], entry, limits } = params;
  const kept = new Map(
    source?.files.filter(({ built }) => !built).map((file) => [file.path, file]),
  );
  for (const path of remove) {
    if (!kept.delete(path)) {
      return fail('file_not_found', path);
    }
  }

  const replaced = new Set(files.map((file) => file.path));
  const keys = new Set<string>();
  const paths = new Set<string>();
  let totalSize = 0;
  for (const file of kept.values()) {
    if (replaced.has(file.path)) {
      kept.delete(file.path);
      continue;
    }
    keys.add(pathKey(file.path));
    paths.add(file.path);
    totalSize += file.size;
  }

  if (kept.size + files.length > limits.files) {
    return fail('too_many_files');
  }
  const added: AddedFile[] = [];
  for (const file of files) {
    if (!isSafeArtifactPath(file.path)) {
      return fail('invalid_path', file.path);
    }
    const key = pathKey(file.path);
    if (keys.has(key)) {
      return fail('duplicate_path', file.path);
    }
    const size = 'load' in file ? file.size : Buffer.byteLength(file.content);
    if (size > limits.fileSize) {
      return fail('file_too_large', file.path);
    }
    keys.add(key);
    paths.add(file.path);
    totalSize += size;
    added.push(toAdded(file));
  }

  if (paths.size === 0) {
    return fail('no_files');
  }
  if (totalSize > limits.versionSize) {
    return fail('version_too_large');
  }
  const resolved = resolveEntry(paths, kind, entry, source?.entry);
  if (!resolved.ok) {
    return resolved;
  }
  const manifest = { kept: [...kept.values()], added, entry: resolved.value, totalSize };
  const isUnchanged = files.length === 0 && remove.length === 0 && resolved.value === source?.entry;
  if (!isUnchanged || source?.toolchain === undefined) {
    return { ok: true, value: manifest };
  }
  const bundle = source.files.filter(({ built }) => built);
  const size = bundle.reduce((total, file) => total + file.size, totalSize);
  return size > limits.versionSize
    ? fail('version_too_large')
    : {
        ok: true,
        value: {
          ...manifest,
          kept: [...manifest.kept, ...bundle],
          totalSize: size,
          toolchain: source.toolchain,
        },
      };
}
