import type { Agent, TFile } from 'librechat-data-provider';
import type { RemoteRunFiles, RemoteRunFileTurn, RunFileInputs } from './ports';
import { isRunFileSharingRequested } from '../files/session';
import { FileInputError } from './documentUrl';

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
  const { user, config } = inputs.req;
  const { fileSharing: policy, capabilities = [] } = config?.endpoints?.agents ?? {};
  if (!isRunFileSharingRequested({ policy, capabilities, agent })) return;
  let selected: TFile[] = [];
  let bindings: RemoteRunFiles | undefined;
  return {
    async selectFiles(ids) {
      const files = await inputs.loadFiles(ids);
      const owned = new Map(
        files.filter((file) => file.user === user?.id).map((file) => [file.file_id, file]),
      );
      selected = ids.map((id) => {
        const file = owned.get(id);
        if (!file) throw new FileInputError('An input file is no longer available.');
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
