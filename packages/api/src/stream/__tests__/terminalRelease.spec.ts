import { InMemoryEventTransport } from '../implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '../implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '../GenerationJobManager';

const id = 'resp_release_race';
let store: InMemoryJobStore;
let jobs: GenerationJobManagerClass;

beforeEach(() => {
  store = new InMemoryJobStore();
  jobs = new GenerationJobManagerClass();
  jobs.configure({ jobStore: store, eventTransport: new InMemoryEventTransport(), isRedis: false });
  jobs.initialize();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await jobs.destroy();
});

/**
 * A finished run whose result is stored. Its worker names itself as the owner; somebody who reads
 * the result does not.
 */
async function finished() {
  const job = await jobs.createJob(id, 'user', 'conversation', {
    initialMetadata: { endpoint: 'responses', terminalPersistenceOwner: 'external' },
  });
  const provider = job.metadata.providerExecutionId ?? '';
  await jobs.beginProviderExecution(id, job.createdAt, provider, 'worker');
  await jobs.completeJob(id, undefined, job.createdAt, {
    expectedProviderExecutionId: provider,
    persistencePending: true,
  });
  await jobs.markProviderExecutionDrained(id, job.createdAt, provider, true);
  return {
    worker: () => jobs.finishProviderTerminalPersistence(id, job.createdAt, provider, 'worker'),
    reader: () => jobs.finishProviderTerminalPersistence(id, job.createdAt, provider),
  };
}

describe('finishProviderTerminalPersistence', () => {
  it.each([
    { first: 'reader', second: 'worker' },
    { first: 'worker', second: 'reader' },
  ] as const)(
    'succeeds for the $second when the $first has just removed the job',
    async ({ first, second }) => {
      const release = await finished();
      const mark = store.markProviderExecutionDrained.bind(store);
      const earlier: boolean[] = [];
      jest.spyOn(store, 'markProviderExecutionDrained').mockImplementationOnce(async (...args) => {
        earlier.push(await release[first]());
        return mark(...args);
      });

      await expect(release[second]()).resolves.toBe(true);
      expect(earlier).toEqual([true]);
      await expect(store.getJob(id)).resolves.toBeNull();
    },
  );

  it('fails while the job is still there and was not released', async () => {
    const { reader } = await finished();
    jest.spyOn(store, 'markProviderExecutionDrained').mockResolvedValueOnce(false);

    await expect(reader()).resolves.toBe(false);
    await expect(store.getJob(id)).resolves.not.toBeNull();
  });

  it('needs no second mark for a run that was taken over, whose owner may set none', async () => {
    const { reader } = await finished();
    const job = await store.getJob(id);
    jest
      .spyOn(store, 'getJob')
      .mockResolvedValueOnce(job && { ...job, providerLeaseRevoked: job.providerExecutionId });
    const mark = jest.spyOn(store, 'markProviderExecutionDrained').mockResolvedValue(false);

    await expect(reader()).resolves.toBe(true);
    expect(mark).not.toHaveBeenCalled();
  });

  it('passes on a storage failure while releasing', async () => {
    const { worker } = await finished();
    jest
      .spyOn(store, 'markProviderExecutionDrained')
      .mockRejectedValueOnce(new Error('storage is down'));

    await expect(worker()).rejects.toThrow('storage is down');
  });

  it('passes on a storage failure while checking whether the job is gone', async () => {
    const { worker } = await finished();
    jest.spyOn(store, 'markProviderExecutionDrained').mockImplementationOnce(async () => {
      jest.spyOn(store, 'getJob').mockRejectedValue(new Error('storage is down'));
      return false;
    });

    await expect(worker()).rejects.toThrow('storage is down');
  });
});
