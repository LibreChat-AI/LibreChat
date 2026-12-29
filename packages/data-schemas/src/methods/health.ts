export interface HealthMethods {
  /**
   * Resolves once the database answers, and rejects when it cannot be reached. A connection that
   * gives no answer in `limitMs` is closed, so the next call takes another. While there is no
   * server to connect to, the driver may wait for one up to its `serverSelectionTimeoutMS`.
   */
  pingDatabase: (limitMs: number) => Promise<void>;
}

export function createHealthMethods(mongoose: typeof import('mongoose')): HealthMethods {
  return {
    async pingDatabase(limitMs) {
      const { db } = mongoose.connection;
      if (!db) throw new Error('The database is not connected');
      await db.command({ ping: 1 }, { signal: AbortSignal.timeout(limitMs) });
    },
  };
}
