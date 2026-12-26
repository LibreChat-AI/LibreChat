import { logger } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import { awaitRunStorage, buildRunHostStorage } from './storage';
import * as shutdown from '~/app/shutdown';

const host = { url: 'http://localhost:3081', webUrl: 'http://localhost:3080', tokenFile: 'token' };
const config = {
  endpoints: { agents: { host, checkpointer: { ttl: 60, checkpointCollectionName: 'saved' } } },
} as AppConfig;
const checkpoints = {
  ttl: 60,
  checkpointCollectionName: 'saved',
  checkpointWritesCollectionName: 'agent_checkpoint_writes',
};
const inMemory = { endpoints: { agents: { host, checkpointer: { type: 'memory' } } } } as AppConfig;

afterEach(() => jest.restoreAllMocks());

describe('buildRunHostStorage', () => {
  it('builds those of the checkpoints where the deployment keeps them', async () => {
    const buildRunStorage = jest.fn(async () => undefined);
    await buildRunHostStorage({ buildRunStorage }, config);
    await buildRunHostStorage({ buildRunStorage }, inMemory);
    expect(buildRunStorage.mock.calls).toEqual([[checkpoints], [undefined]]);
  });

  it('builds nothing where one process does everything', async () => {
    const buildRunStorage = jest.fn(async () => undefined);
    await buildRunHostStorage({ buildRunStorage }, { endpoints: { agents: {} } } as AppConfig);
    await buildRunHostStorage({ buildRunStorage });
    expect(buildRunStorage).not.toHaveBeenCalled();
  });

  it('does not end the web process when it fails', async () => {
    const failure = new Error('The database is not connected');
    const log = jest.spyOn(logger, 'error').mockImplementation();
    await buildRunHostStorage({ buildRunStorage: () => Promise.reject(failure) }, config);
    expect(log).toHaveBeenCalledWith(expect.any(String), failure);
  });
});

describe('awaitRunStorage', () => {
  it('waits for a missing index and names it once', async () => {
    const log = jest.spyOn(logger, 'warn').mockImplementation();
    const findMissingRunStorage = jest
      .fn(async (): Promise<string[]> => [])
      .mockResolvedValueOnce(['AuditLog {"seq":1}'])
      .mockResolvedValueOnce(['AuditLog {"seq":1}']);
    await awaitRunStorage({ findMissingRunStorage }, config, 1);
    expect(findMissingRunStorage.mock.calls).toEqual([[checkpoints], [checkpoints], [checkpoints]]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('AuditLog {"seq":1}'));
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/endpoints\.agents\.host.*restart it/));
  });

  it('fails when the database refuses to say what is there', async () => {
    const findMissingRunStorage = () => Promise.reject(new Error('not authorized'));
    await expect(awaitRunStorage({ findMissingRunStorage }, config, 1)).rejects.toThrow(
      'not authorized',
    );
  });

  it('stops waiting at shutdown', async () => {
    jest.spyOn(logger, 'warn').mockImplementation();
    jest.spyOn(shutdown, 'isShutdownInProgress').mockReturnValueOnce(false).mockReturnValue(true);
    const findMissingRunStorage = async () => ['AuditLog {"seq":1}'];
    await expect(awaitRunStorage({ findMissingRunStorage }, config, 1)).rejects.toThrow(
      'Shut down before',
    );
  });
});
