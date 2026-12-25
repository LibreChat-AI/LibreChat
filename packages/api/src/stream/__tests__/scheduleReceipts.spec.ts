import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { verify } from './helpers/scheduleReceipts';

it('retains all denial evidence under memory metadata/status writes and clears', async () => {
  const store = new InMemoryJobStore();
  const stream = await verify(store);
  await expect(store.getJob(stream)).resolves.toBeNull();
});
