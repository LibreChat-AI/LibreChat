import { getDeploymentSkillDownloadStream, isDeploymentSkillFileSource } from './deployment';
import { PLUGIN_SKILL_SOURCE } from '~/plugins/library/ids';

export interface SkillStrategiesDeps<T> {
  /** The functions of a file storage. */
  getStrategyFunctions: (source: string) => T;
  openPluginFile: (filepath: string) => Promise<NodeJS.ReadableStream>;
}

export interface SkillFileReader {
  getDownloadStream: (req: unknown, filepath: string) => Promise<NodeJS.ReadableStream>;
}

/** Where the files of a skill are read: on this machine for those of the operator and of plugins. */
export const createSkillStrategies =
  <T>({ getStrategyFunctions, openPluginFile }: SkillStrategiesDeps<T>) =>
  (source: string): T | SkillFileReader => {
    if (isDeploymentSkillFileSource(source)) {
      return { getDownloadStream: (_req, filepath) => getDeploymentSkillDownloadStream(filepath) };
    }
    if (source === PLUGIN_SKILL_SOURCE) {
      return { getDownloadStream: (_req, filepath) => openPluginFile(filepath) };
    }
    return getStrategyFunctions(source);
  };
