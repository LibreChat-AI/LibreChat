import fs from 'fs';
import type { PluginErrorCode, PluginSource } from 'librechat-data-provider';
import type { SkillRepoDownload } from '~/skills/githubImport';
import type { PackageFiles } from './package';
import type { PluginLimits } from './limits';
import { parseGitHubSkillSource, downloadFailure } from '~/skills/githubImport';
import { PackageError, openArchive } from './package';

/**
 * Where the files come from: an address a person typed, a ZIP file (its content or its path), or
 * where they came from before.
 */
export type PluginOrigin =
  | { address: string }
  | { file: Buffer | string }
  | { source: PluginSource };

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

/** Opens a ZIP file, or the archive of a public repository, at `commit` if one is given. */
export async function openSource(
  origin: PluginOrigin,
  limits: PluginLimits,
  download: SkillRepoDownload,
  commit?: string,
): Promise<OpenedSource> {
  if ('file' in origin) {
    const { file } = origin;
    const archive = typeof file === 'string' ? await fs.promises.readFile(file) : file;
    const { files } = await openArchive(archive, limits);
    return { files, source: { type: 'upload' } };
  }
  const source = 'source' in origin ? origin.source : readAddress(origin.address);
  if (!source?.repository) {
    throw new PackageError('invalid_source');
  }
  let archive: Buffer;
  try {
    archive = await download(
      `${source.repository}/zip/${commit ?? source.ref ?? 'HEAD'}`,
      limits.maxZipBytes,
      limits.downloadTimeoutMs,
    );
  } catch (error) {
    const failure = await downloadFailure(error);
    throw new PackageError(failures.get(failure.error) ?? 'github_unavailable', {
      ...(failure.retryAt !== undefined && { retryAt: failure.retryAt }),
    });
  }
  const { files, comment } = await openArchive(archive, limits, true);
  if (!/^[a-f0-9]{40}$/.test(comment) || (commit !== undefined && commit !== comment)) {
    throw new PackageError('invalid_archive');
  }
  return { files, source, commit: comment };
}
