import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  PluginContents,
  PluginChoices,
  PluginSource,
  PluginGrant,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { SkillRepoDownload } from '~/skills/githubImport';
import type { PluginMcpServer } from '../types';
import type { PackageFiles } from './package';
import type { PluginOrigin } from './source';
import { selectPackage, unpackPackage, findPackages } from './package';
import { fetchSource, needsDownload, openSource } from './source';
import { describePlugin, listGrants } from './contents';
import { pluginLimits } from './limits';

export interface PackageRequest {
  origin: PluginOrigin;
  /** Which package, where there are several. */
  path?: string;
  /** Exactly this state of the repository. */
  commit?: string;
}

export interface ReadPackage {
  type: 'package';
  files: PackageFiles;
  source: PluginSource;
  commit?: string;
  checksum: string;
  size: number;
  contents: PluginContents;
  texts: Map<string, string>;
  grants: PluginGrant[];
  /** As declared, with the values of their headers. */
  servers: PluginMcpServer[];
}

/** The request with the archive of its repository in place of the address. An upload stays as it is. */
export async function fetchPackage(
  request: PackageRequest,
  download: SkillRepoDownload,
  config?: AppConfig,
): Promise<PackageRequest> {
  const { origin, commit } = request;
  return needsDownload(origin)
    ? { ...request, origin: await fetchSource(origin, pluginLimits(config), download, commit) }
    : request;
}

/**
 * Reads one package the way the operator's plugins are read, from a folder that is gone again
 * afterwards. Answers with the choices where there are several and none was chosen.
 */
export async function readPackage(
  { origin, path: chosen, commit }: PackageRequest,
  config?: AppConfig,
): Promise<ReadPackage | PluginChoices> {
  const limits = pluginLimits(config);
  const opened = await openSource(origin, limits, commit);
  const choices = await findPackages(
    opened.files,
    chosen ?? opened.source.path,
    chosen !== undefined,
  );
  if (choices.length > 1) {
    return { type: 'choices', choices, ...(opened.commit && { commit: opened.commit }) };
  }
  const [choice] = choices;
  const { files, notices } = await selectPackage(opened.files, choice.path, limits);
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'librechat-plugin-'));
  try {
    const root = path.join(directory, 'package');
    await fs.promises.mkdir(root);
    const { checksum, size } = await unpackPackage(files, root, limits, config?.filters);
    const { contents, texts, servers } = await describePlugin(root, path.join(directory, 'data'));
    contents.notices.unshift(...notices);
    const { path: _folder, ...source } = opened.source;
    return {
      type: 'package',
      files,
      size,
      texts,
      servers,
      checksum,
      contents,
      grants: listGrants(contents, checksum),
      source: {
        ...source,
        ...(source.type === 'github' && choice.path && { path: choice.path }),
      },
      ...(opened.commit && { commit: opened.commit }),
    };
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}
