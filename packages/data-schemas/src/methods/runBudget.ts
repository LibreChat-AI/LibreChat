import { createRunBudgetModel } from '~/models/runBudget';

export interface RunBudgetMethods {
  openRunBudget: (id: string, ceiling: number) => Promise<void>;
  reserveRunSpend: (id: string, call: string, amount: number) => Promise<boolean>;
  settleRunSpend: (id: string, call: string, held: number, used: number) => Promise<void>;
}

const writeConcern = { w: 'majority' as const, j: true };

/** A newer reservation can supersede the settlement slot, but never refund its hold. */
export function createRunBudgetMethods(mongoose: typeof import('mongoose')): RunBudgetMethods {
  const ledger = () => createRunBudgetModel(mongoose);
  return {
    async openRunBudget(id, ceiling) {
      await ledger().updateOne(
        { _id: id },
        { $setOnInsert: { remaining: ceiling } },
        { upsert: true, writeConcern },
      );
    },
    async reserveRunSpend(id, call, amount) {
      const result = await ledger().updateOne(
        { _id: id, remaining: { $gte: amount }, call: { $ne: call } },
        { $inc: { remaining: -amount }, $set: { call, held: amount } },
        { writeConcern },
      );
      return result.modifiedCount === 1;
    },
    async settleRunSpend(id, call, held, used) {
      if (used < 0 || used > held) throw new RangeError('Invalid run budget settlement');
      await ledger().updateOne(
        { _id: id, call, held },
        { $inc: { remaining: held - used }, $unset: { call: 1, held: 1 } },
        { writeConcern },
      );
    },
  };
}
