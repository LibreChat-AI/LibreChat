export interface HealthMethods {
  /** Resolves once the database answers, and rejects when it cannot be reached. */
  pingDatabase: () => Promise<void>;
}

export function createHealthMethods(mongoose: typeof import('mongoose')): HealthMethods {
  return {
    async pingDatabase() {
      const { db } = mongoose.connection;
      if (!db) throw new Error('The database is not connected');
      await db.command({ ping: 1 });
    },
  };
}
