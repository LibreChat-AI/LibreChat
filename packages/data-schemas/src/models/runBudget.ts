import { Schema } from 'mongoose';
import type { Model } from 'mongoose';

interface RunBudget {
  _id: string;
  remaining: number;
  call?: string;
  held?: number;
}

const schema = new Schema<RunBudget>({
  _id: { type: String, required: true },
  remaining: { type: Number, required: true },
  call: String,
  held: Number,
});

export function createRunBudgetModel(mongoose: typeof import('mongoose')): Model<RunBudget> {
  return mongoose.models.RunBudget ?? mongoose.model<RunBudget>('RunBudget', schema);
}
