import { FileSources } from 'librechat-data-provider';
import { isFileDeleting } from '@librechat/data-schemas';
import type { Agent, TFile } from 'librechat-data-provider';
import type { RemoteRunFiles, RemoteRunFileTurn, RunFileInputs } from './ports';
import { isRunFileSharingRequested } from '../files/session';

/** Nothing for an agent that keeps its files to itself. Documents sent inline are not stored, so
 *  only the agent they were sent to can read them. */
export function createRemoteRunFileTurn({
  agent,
  create,
  ...inputs
}: Pick<RunFileInputs, 'req' | 'loadFiles' | 'filterFiles'> & {
  agent: Pick<Agent, 'subagents'>;
  create: (run: RunFileInputs) => RemoteRunFiles;
}): RemoteRunFileTurn | undefined {
  const { fileSharing: policy, capabilities = [] } = inputs.req.config?.endpoints?.agents ?? {};
  if (!isRunFileSharingRequested({ policy, capabilities, agent })) return;
  const read = new Map<string, TFile>();
  let selected: TFile[] = [];
  let bindings: RemoteRunFiles | undefined;
  return {
    async getOwnedFiles(ids, owner) {
      const files = await inputs.loadFiles(ids);
      return files.flatMap((file) => {
        if (
          file.user !== owner.userId ||
          (file.tenantId ?? null) !== (owner.tenantId ?? null) ||
          isFileDeleting(file)
        )
          return [];
        read.set(file.file_id, file);
        const { file_id, filename, filepath, storageKey, bytes, type, metadata, expiredAt } = file;
        return {
          file_id,
          filename,
          filepath,
          storageKey,
          bytes,
          type,
          metadata,
          source: file.source ?? FileSources.local,
          expiredAt: expiredAt == null ? null : new Date(expiredAt),
        };
      });
    },
    selectFiles(ids) {
      selected = ids.map((id) => {
        const file = read.get(id);
        if (!file) throw new Error('A file was admitted that this run did not read.');
        return file;
      });
    },
    bind(run) {
      bindings = create({ ...inputs, ...run, requestFiles: selected, getInputs: () => selected });
      return bindings;
    },
    close: async () => {
      await bindings?.session.close();
    },
  };
}
