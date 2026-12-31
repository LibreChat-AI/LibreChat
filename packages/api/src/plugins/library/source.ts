import fs from 'fs';
import type { PluginErrorCode, PluginSource } from 'librechat-data-provider';
import type { SkillRepoDownload } from '~/skills/githubImport';
import type { PackageFiles } from './package';
import type { PluginLimits } from './limits';
import { parseGitHubSkillSource, downloadFailure } from '~/skills/githubImport';
import { PackageError, openArchive } from './package';

/** An address a person typed, or where the files came from before. */
type RemoteOrigin = { address: string } | { source: PluginSource };

/** The downloaded archive of a repository. */
interface FetchedOrigin {
  archive: Buffer;
  from: PluginSource;
}

/** Where the files come from: a repository, or a ZIP file (its content or its path). */
export type PluginOrigin = RemoteOrigin | FetchedOrigin | { file: Buffer | string };

export interface OpenedSource {
  files: PackageFiles;
  source: PluginSource;
  commit?: string;
}

const failures = new Map<string, PluginErrorCode>([
  ['github_timeout', 'github_timeout'],
  ['github_rate_limited', 'github_rate_limited'],
  ['skill_repository_too_large', 'plugin_too_large'],
  ['skill_repository_not_found', 'repository_not_found'],
]);

function readAddress(address: string): PluginSource | null {
  const parsed = parseGitHubSkillSource(address);
  if (!parsed || parsed.skill !== undefined) {
    return null;
  }
  const { owner, repo, ref, folder } = parsed;
  return {
    type: 'github',
    repository: `${owner}/${repo}`,
    ...(ref !== 'HEAD' && { ref }),
    ...(folder && { path: folder }),
  };
}

export const needsDownload = (origin: PluginOrigin): origin is RemoteOrigin =>
  'address' in origin || 'source' in origin;

/** Downloads the archive of a public repository, at `commit` if one is given. */
export async function fetchSource(
  origin: RemoteOrigin,
  limits: PluginLimits,
  download: SkillRepoDownload,
  commit?: string,
): Promise<FetchedOrigin> {
  const from = 'source' in origin ? origin.source : readAddress(origin.address);
  if (!from?.repository) {
    throw new PackageError('invalid_source');
  }
  try {
    const archive = await download(
      `${from.repository}/zip/${commit ?? from.ref ?? 'HEAD'}`,
      limits.maxZipBytes,
      limits.downloadTimeoutMs,
    );
    return { archive, from };
  } catch (error) {
    const failure = await downloadFailure(error);
    throw new PackageError(failures.get(failure.error) ?? 'github_unavailable', {
      ...(failure.retryAt !== undefined && { retryAt: failure.retryAt }),
    });
  }
}

/** Opens a ZIP file, or a downloaded repository, which has to be at `commit` if one is given. */
export async function openSource(
  origin: PluginOrigin,
  limits: PluginLimits,
  commit?: string,
): Promise<OpenedSource> {
  if (needsDownload(origin)) {
    throw new Error('[plugins] A repository is opened before it is downloaded');
  }
  if ('file' in origin) {
    const { file } = origin;
    const archive = typeof file === 'string' ? await fs.promises.readFile(file) : file;
    const { files } = await openArchive(archive, limits);
    return { files, source: { type: 'upload' } };
  }
  const { files, comment } = await openArchive(origin.archive, limits, true);
  if (!/^[a-f0-9]{40}$/.test(comment) || (commit !== undefined && commit !== comment)) {
    throw new PackageError('invalid_archive');
  }
  return { files, source: origin.from, commit: comment };
}
