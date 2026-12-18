import { setTimeout as sleep } from 'node:timers/promises';
import { readServerTime } from './clock';

it('asks a slow primary for its clock once for a burst of reads', async () => {
  const command = jest.fn(async () => {
    await sleep(300);
    return { isWritablePrimary: true, localTime: new Date() };
  });
  const client = { on: jest.fn() };
  const db = {
    connection: { db: { command }, readyState: 1, getClient: () => client },
  } as unknown as typeof import('mongoose');
  await readServerTime(db);
  await Promise.all([readServerTime(db), readServerTime(db), readServerTime(db)]);
  expect(command).toHaveBeenCalledTimes(1);
});
