import { EImageOutputType, FileSources } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { MCPManager } from '~/mcp/MCPManager';
import { createResumeContext } from './context';

type Input = Parameters<typeof createResumeContext>[0];

const user = {
  _id: 'user-1',
  id: 'user-1',
  role: 'USER',
  email: 'user@example.com',
  emailVerified: true,
  provider: 'local',
};
const base: AppConfig = {
  config: {},
  fileStrategy: FileSources.local,
  imageOutputType: EImageOutputType.PNG,
};
const remembering: AppConfig = { ...base, memory: { personalize: true } };

function setup({
  config = remembering,
  use = true,
  ...rest
}: Partial<Input['req']> & { use?: boolean } = {}) {
  const getRoleByName = jest.fn().mockResolvedValue({ permissions: { MEMORIES: { USE: use } } });
  const getFormattedMemories = jest.fn(async () => ({
    withKeys: 'note: green',
    withoutKeys: 'green',
  }));
  const agent = { id: 'first', instructions: ' Be brief. ', additional_instructions: ' ' };
  const apply = createResumeContext({
    req: { user, config, ...rest },
    primary: agent,
    mcpManager: {} as MCPManager,
    getRoleByName,
    getFormattedMemories,
    getUserMemories: jest.fn(async () => []),
  });
  return { agent, apply, getRoleByName, getFormattedMemories };
}

describe('createResumeContext', () => {
  it('tells the agent what it knew before the pause: the memories, then its files', async () => {
    const { agent, apply } = setup();
    await apply(agent, 'File text');
    expect(agent.instructions).toBe('Be brief.');
    expect(agent.additional_instructions).toMatch(/about the user:\ngreen\n\nFile text$/);
  });

  it.each([
    ['the role may not use memories', { use: false }],
    ['the person turned them off', { user: { ...user, personalization: { memories: false } } }],
    ['they are disabled', { config: { ...base, memory: { disabled: true } } }],
  ])('leaves memories out when %s', async (_label, input) => {
    const { agent, apply, getFormattedMemories } = setup(input);
    await apply(agent, 'File text');
    expect(agent.additional_instructions).toBe('File text');
    expect(getFormattedMemories).not.toHaveBeenCalled();
  });

  it('reads nothing when memories are not set up', async () => {
    const { agent, apply, getRoleByName } = setup({ config: base });
    await apply(agent);
    expect(agent.additional_instructions).toBeUndefined();
    expect(getRoleByName).not.toHaveBeenCalled();
  });

  it('refuses the run when the content filter does not allow a memory', async () => {
    const pii = {
      starterPatterns: [],
      customPatterns: [{ id: 'colour', label: 'colour', regex: 'green' }],
    };
    const { agent, apply } = setup({ config: { ...remembering, filters: { memories: { pii } } } });
    await expect(apply(agent)).rejects.toMatchObject({ name: 'ContentFilterError' });
  });
});
