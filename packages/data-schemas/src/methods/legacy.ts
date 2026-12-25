import { tenantFilter, resolveTenantScope } from '~/tenant/policy';

export function createLegacyMethods(mongoose: typeof import('mongoose')): {
  deleteLegacyAssistants: (userId: string) => Promise<number>;
} {
  /** Erase retired provider records without registering a model or creating a collection. */
  async function deleteLegacyAssistants(userId: string): Promise<number> {
    if (typeof userId !== 'string' || !mongoose.isObjectIdOrHexString(userId)) {
      throw new TypeError('Expected a valid user id');
    }
    const scope = tenantFilter(resolveTenantScope('Legacy assistant erasure'));
    const db = mongoose.connection.db;
    if (!db) {
      throw new Error('MongoDB is not connected');
    }
    const { deletedCount } = await db.collection('assistants').deleteMany({
      user: new mongoose.Types.ObjectId(userId),
      ...scope,
    });
    return deletedCount;
  }

  return { deleteLegacyAssistants };
}

export type LegacyMethods = ReturnType<typeof createLegacyMethods>;
