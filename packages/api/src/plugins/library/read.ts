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
import type { PackageFiles } from './package';
import type { PluginOrigin } from './source';
import { selectPackage, unpackPackage, findPackages } from './package';
import { describePlugin, listGrants } from './contents';
import { pluginLimits } from './limits';
import { openSource } from './source';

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
}

/**
 * Reads one package the way the operator's plugins are read, from a folder that is gone again
 * afterwards. Answers with the choices where there are several and none was chosen.
 */
export async function readPackage(
  { origin, path: chosen, commit }: PackageRequest,
  download: SkillRepoDownload,
  config?: AppConfig,
): Promise<ReadPackage | PluginChoices> {
  const limits = pluginLimits(config);
  const opened = await openSource(origin, limits, download, commit);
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
    const { checksum, programs, size } = await unpackPackage(files, root, limits, config?.filters);
    const { contents, texts } = await describePlugin(root, path.join(directory, 'data'));
    contents.notices.unshift(...notices);
    const { path: _folder, ...source } = opened.source;
    return {
      type: 'package',
      files,
      size,
      texts,
      checksum,
      contents,
      grants: listGrants(contents, programs),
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
