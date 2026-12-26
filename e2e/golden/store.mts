import { MongoClient } from 'mongodb';
import type { Db, Document } from 'mongodb';
import type { Attempt } from './provider.mts';

/** Collections a run writes to that a case reads back. */
const WATCHED = ['messages', 'conversations', 'transactions', 'agentkeyruns'] as const;
type Watched = (typeof WATCHED)[number];

/** Reads what a run left in MongoDB, with the driver and not the app's own models. */
export class Store {
  private client: MongoClient;
  private seen = new Map<Watched, Set<string>>();

  constructor(uri: string) {
    /* Named, so `count.mts` can leave out what the harness itself reads. */
    this.client = new MongoClient(uri, { appName: 'golden' });
  }

  get db(): Db {
    return this.client.db();
  }

  stop(): Promise<void> {
    return this.client.close();
  }

  /** Sets what the owner has left; a user's first run would set it to the start balance. */
  async balance(credits: number): Promise<void> {
    const left = { $set: { tokenCredits: credits } };
    const { matchedCount } = await this.db.collection('balances').updateMany({}, left);
    if (matchedCount === 0) throw new Error('The owner has no balance yet');
  }

  /** Forgets everything stored so far, so a case reads only what it caused. */
  async mark(): Promise<void> {
    for (const name of WATCHED) {
      const ids = await this.db.collection(name).distinct('_id');
      this.seen.set(name, new Set(ids.map(String)));
    }
  }

  /** Documents of the collection that did not exist at the last `mark`, oldest first. */
  async fresh(name: Watched): Promise<Document[]> {
    const rows = await this.db.collection(name).find().sort({ $natural: 1 }).toArray();
    /* A copied message keeps its time. Its id may come from MongoDB and that of the original from
       the app, so between the two the order in which they were written decides. */
    rows.sort((a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0));
    const seen = this.seen.get(name);
    return rows.filter((row) => !seen?.has(String(row._id)));
  }

  /**
   * Waits until `done` holds and nothing the case watches has changed for a moment, so a write
   * that comes after the run looked finished, such as a second usage record, is still caught.
   */
  async settled(done: () => Promise<boolean>, timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let last = '';
    let still = 0;
    while (still < 4) {
      if (Date.now() > deadline) throw new Error(`The run did not settle: ${last.slice(0, 2000)}`);
      const rows = await Promise.all(WATCHED.map((name) => this.fresh(name)));
      const now = JSON.stringify(rows);
      still = now === last && (await done()) ? still + 1 : 0;
      last = now;
      await new Promise((resolve) => setTimeout(resolve, 75));
    }
  }
}

/** Spend records in a fixed order: the app writes the two halves of a pair in either one. */
export function byAttempt(rows: Document[]): Document[] {
  const key = (row: Document) =>
    [row.model, row.context, Math.abs(row.rawAmount ?? 0), row.tokenType].join(' ');
  return [...rows].sort((a, b) => (key(a) < key(b) ? -1 : 1));
}

/**
 * What is wrong with the spend records, given what the provider charged for: each attempt that
 * reported usage has exactly one prompt and one completion record with its numbers, and no
 * record stands without an attempt. The app charges an estimate for an attempt it abandoned, which
 * reported nothing: one pair at most, whose numbers the recording keeps.
 */
export function auditUsage(attempts: Attempt[], rows: Document[]): string[] {
  const problems: string[] = [];
  const open = rows.map((row) => `${row.model} ${row.tokenType} ${Math.abs(row.rawAmount ?? 0)}`);
  for (const { model, usage } of attempts) {
    if (!usage) continue;
    for (const expected of [
      `${model} prompt ${usage.input}`,
      `${model} completion ${usage.output}`,
    ]) {
      const index = open.indexOf(expected);
      if (index < 0) problems.push(`missing: ${expected}`);
      else open.splice(index, 1);
    }
  }
  for (const { model, outcome } of attempts) {
    if (outcome !== 'abandoned') continue;
    for (const half of ['prompt', 'completion']) {
      const index = open.findIndex((row) => row.startsWith(`${model} ${half} `));
      if (index >= 0) open.splice(index, 1);
    }
  }
  return [...problems, ...open.map((extra) => `without an attempt: ${extra}`)];
}
