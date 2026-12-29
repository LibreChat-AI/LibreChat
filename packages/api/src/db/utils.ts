import { logger } from '@librechat/data-schemas';
import type { mongo } from 'mongoose';

type Purpose = 'check' | 'migration';

function unauthorized(error: unknown): boolean {
  return (
    error instanceof Error &&
    (('code' in error && error.code === 13) ||
      ('codeName' in error && error.codeName === 'Unauthorized'))
  );
}

/**
 * Ensures that a collection exists in the database.
 * For DocumentDB compatibility, it tries multiple approaches.
 * @param db - The MongoDB database instance
 * @param collectionName - The name of the collection to ensure exists
 * @param purpose Only startup checks can continue without proof that an empty collection exists.
 */
export async function ensureCollectionExists(
  db: mongo.Db,
  collectionName: string,
  purpose: Purpose = 'migration',
): Promise<void> {
  let readableEmpty = false;
  try {
    const collections = await db
      .listCollections({ name: collectionName }, { nameOnly: true, authorizedCollections: true })
      .toArray();
    if (collections.length > 0) {
      logger.debug(`Collection already exists: ${collectionName}`);
      return;
    }
  } catch {
    // Restricted roles may be able to read a collection but not list or create it.
    const collection = db.collection(collectionName);
    try {
      if ((await collection.indexes()).length > 0) {
        return;
      }
    } catch (error) {
      // A missing namespace can also read as empty. Still try creation before falling back.
      const row = await collection.findOne({}, { projection: { _id: 1 } }).catch(() => undefined);
      if (row != null) {
        return;
      }
      readableEmpty = row === null && unauthorized(error);
    }
  }

  try {
    await db.createCollection(collectionName);
    logger.info(`Created collection: ${collectionName}`);
  } catch (error) {
    if (purpose === 'check' && readableEmpty && unauthorized(error)) {
      return;
    }
    // Another process may have created it since the check.
    if (
      error instanceof Error &&
      (('code' in error && error.code === 48) ||
        ('codeName' in error && error.codeName === 'NamespaceExists'))
    ) {
      return;
    }
    throw error;
  }
}

/**
 * Ensures that all required collections exist for the permission system.
 * This includes aclentries, groups, accessroles, and any other collections
 * needed for migrations and permission checks.
 * @param db - The MongoDB database instance
 * @param purpose Defaults to strict collection checks for migration scripts.
 */
export async function ensureRequiredCollectionsExist(
  db: mongo.Db,
  purpose: Purpose = 'migration',
): Promise<void> {
  const requiredCollections = [
    'aclentries', // ACL permission entries
    'groups', // User groups
    'accessroles', // Access roles for permissions
    'agents', // Agents collection
    'promptgroups', // Prompt groups collection
    'projects', // Projects collection
    'chatprojects', // Private chat organization projects
  ];

  logger.debug('Ensuring required collections exist for permission system');

  for (const collectionName of requiredCollections) {
    await ensureCollectionExists(db, collectionName, purpose);
  }

  logger.debug('All required collections have been checked/created');
}
