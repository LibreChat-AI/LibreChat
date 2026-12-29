import type { IPluginAuth } from '@librechat/data-schemas';
import type { RunSecrets } from '~/agents/host/context';
import { createToolValueReader, ToolValueNotFoundError } from './value';
import { inPublicRun } from '~/agents/__tests__/helpers/publicRun';
import { OwnAccessRefusedError } from '~/agents/ownAccess';
import { withRunTicket } from '~/agents/host/context';
import { loadCurrentUserVars } from '~/mcp/auth';

describe('saved values in the run process', () => {
  it('are asked for only where one exists and the run may use it', async () => {
    const value = jest.fn(async () => 'key');
    const values = jest.fn(async () => ({ mcp_weather: { TOKEN: 'mine' } }));
    const secrets = { value, servers: { values } } as unknown as RunSecrets;
    const saved = { pluginKey: 'mcp_weather', authField: 'TOKEN', value: 'sealed' } as IPluginAuth;
    const read = createToolValueReader({
      findOnePluginAuth: async ({ authField }) => (authField === 'TOKEN' ? saved : null),
    });
    const inRun = <T>(work: () => Promise<T>) =>
      inPublicRun(() => withRunTicket('ticket', work, { secrets }));

    await expect(inRun(() => read('user', 'MISSING'))).rejects.toThrow(ToolValueNotFoundError);
    await expect(inRun(() => read('user', 'TOKEN'))).rejects.toThrow(OwnAccessRefusedError);
    await expect(
      inRun(() =>
        loadCurrentUserVars({
          userId: 'user',
          serverName: 'weather',
          serverConfig: { type: 'streamable-http', url: 'http://localhost' },
          findPluginAuthsByKeys: async () => [saved],
        }),
      ),
    ).rejects.toThrow('could not be read');
    expect(value).not.toHaveBeenCalled();
    expect(values).not.toHaveBeenCalled();
  });
});
