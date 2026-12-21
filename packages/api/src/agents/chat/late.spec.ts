import type { IMongoFile } from '@librechat/data-schemas';
import { collectLoadedAgents } from '../instructions/run';
import { prepareLateChatAgents } from './late';

const MB = 1024 * 1024;

const file = (file_id: string, bytes: number) =>
  ({ file_id, bytes, type: 'application/pdf', filename: `${file_id}.pdf` }) as IMongoFile;

function setup({ steered, child }: { steered?: IMongoFile[]; child: IMongoFile }) {
  const agent = { id: 'child', endpoint: 'openAI', agentContextAttachments: [child] };
  const late = { id: 'child', resolve: async () => agent };
  const turn = {
    turnSharedAttachmentFiles: steered,
    turnScopedAttachmentsByAgentId: new Map<string, IMongoFile[]>(),
    turnAttachmentEndpointsByAgentId: new Map<string, { endpoint?: string | null }>(),
  };
  const lists = { scopedFiles: [] as IMongoFile[], telemetryFiles: [] as IMongoFile[] };
  const admit = jest.fn(async () => undefined);
  const buildScopedContext = jest.fn(async () => new Map([['child', 'Text of the file']]));
  prepareLateChatAgents(turn, [{ id: 'root', lazySubagentConfigs: [late] }], {
    ...lists,
    admit,
    prepared: [],
    sharedFiles: [],
    buildScopedContext,
    collect: collectLoadedAgents,
    scope: { endpoint: 'openAI' },
  });
  return { agent, late, turn, lists, admit, buildScopedContext };
}

describe('prepareLateChatAgents', () => {
  it('counts the files of a late agent and gives it their text', async () => {
    const child = file('own', MB);
    const { agent, late, turn, lists, admit } = setup({ child });
    await expect(late.resolve()).resolves.toBe(agent);
    expect(admit).toHaveBeenCalledWith(agent, 'Text of the file');
    expect(lists).toEqual({ scopedFiles: [child], telemetryFiles: [child] });
    expect(turn.turnScopedAttachmentsByAgentId).toEqual(new Map([['child', [child]]]));
    expect(turn.turnAttachmentEndpointsByAgentId).toEqual(
      new Map([['child', { endpoint: 'openAI' }]]),
    );
  });

  it('counts the files that steering added, and refuses before it reads any text', async () => {
    const steered = [file('steered', 2000 * MB)];
    const { late, admit, buildScopedContext } = setup({ steered, child: file('own', 20 * MB) });
    await expect(late.resolve()).rejects.toMatchObject({ code: 'AGENT_ATTACHMENT_LIMIT_EXCEEDED' });
    expect(buildScopedContext).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();
  });
});
