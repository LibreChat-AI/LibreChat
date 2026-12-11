import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createRunBudgetMethods } from './runBudget';

const ledger = createRunBudgetMethods(mongoose);
let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('keeps an unknown attempt charged across recovery and settles a later attempt only once', async () => {
  await ledger.openRunBudget('recovery', 100);
  expect(await ledger.reserveRunSpend('recovery', 'lost', 70)).toBe(true);

  const recovered = createRunBudgetMethods(mongoose);
  await recovered.openRunBudget('recovery', 1_000);
  expect(await recovered.reserveRunSpend('recovery', 'too-large', 31)).toBe(false);
  expect(await recovered.reserveRunSpend('recovery', 'retry', 30)).toBe(true);
  await ledger.settleRunSpend('recovery', 'lost', 70, 0);
  await recovered.settleRunSpend('recovery', 'retry', 30, 10);
  await recovered.settleRunSpend('recovery', 'retry', 30, 10);
  expect(await recovered.reserveRunSpend('recovery', 'too-large', 21)).toBe(false);
  expect(await recovered.reserveRunSpend('recovery', 'last', 20)).toBe(true);
});

it('admits only one concurrent hold when both cannot fit', async () => {
  await ledger.openRunBudget('concurrent', 100);
  const results = await Promise.all([
    ledger.reserveRunSpend('concurrent', 'first', 75),
    ledger.reserveRunSpend('concurrent', 'second', 75),
  ]);
  expect(results.sort()).toEqual([false, true]);
});
