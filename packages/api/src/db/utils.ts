import { logger } from '@librechat/data-schemas';
import type { mongo } from 'mongoose';

/**
 * Ensures that a collection exists in the database.
 * For DocumentDB compatibility, it tries multiple approaches.
 * @param db - The MongoDB database instance
 * @param collectionName - The name of the collection to ensure exists
 */
export async function ensureCollectionExists(db: mongo.Db, collectionName: string): Promise<void> {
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
    } catch {
      // A document proves existence, but an empty read cannot.
      const readable = await collection
        .findOne({}, { projection: { _id: 1 } })
        .then(Boolean, () => false);
      if (readable) {
        return;
      }
    }
  }

  try {
    await db.createCollection(collectionName);
    logger.info(`Created collection: ${collectionName}`);
  } catch (error) {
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
 */
export async function ensureRequiredCollectionsExist(db: mongo.Db): Promise<void> {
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
    await ensureCollectionExists(db, collectionName);
  }

  logger.debug('All required collections have been checked/created');
}
