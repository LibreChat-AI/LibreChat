import type { IUser } from '~/types';
import userSchema from '~/schema/user';

/** Users as a process sees them that may not read their passwords or second factors. */
export const USER_VIEW = 'run_users';

/** Never loaded unless asked for, but a run asks whether its owner is being deleted. */
const KEPT = new Set(['agentTriggerDeletionStartedAt', 'subagentAdmissionFences']);

/**
 * What the view leaves out: every field that is not loaded unless asked for, which a new secret
 * field is too, and the sessions. A check on a field that is left out finds it missing.
 */
export function listHiddenUserFields(): string[] {
  const hidden = ['refreshToken'];
  userSchema.eachPath((name, type) => {
    if (type.options.select === false && !KEPT.has(name)) hidden.push(name);
  });
  return hidden;
}

const NAMESPACE_EXISTS = 48;

/** Creates the view, or gives an older one the fields of this version. */
export async function buildUserView(mongoose: typeof import('mongoose')): Promise<void> {
  const { db } = mongoose.connection;
  if (!db) throw new Error('The database is not connected');
  const viewOn = 'users';
  const hidden = Object.fromEntries(listHiddenUserFields().map((name) => [name, 0]));
  const pipeline = [{ $project: hidden }];
  try {
    await db.createCollection(USER_VIEW, { viewOn, pipeline });
  } catch (error) {
    if ((error as { code?: number }).code !== NAMESPACE_EXISTS) throw error;
    await db.command({ collMod: USER_VIEW, viewOn, pipeline });
  }
}

const UNAUTHORIZED = 13;

/**
 * Reads users through the view if the database refuses this process the users themselves. A
 * login that may read them gains nothing from it, and not every database has views.
 */
export async function useUserView(mongoose: typeof import('mongoose')): Promise<void> {
  const { db } = mongoose.connection;
  if (!db) throw new Error('The database is not connected');
  try {
    await db.command({ count: 'users', limit: 1 });
    return;
  } catch (error) {
    if ((error as { code?: number }).code !== UNAUTHORIZED) throw error;
  }
  mongoose.deleteModel('User');
  mongoose.model<IUser>('User', userSchema, USER_VIEW);
}

/** Whether this process reads users through the view and it is not there. */
export async function isUserViewMissing(mongoose: typeof import('mongoose')): Promise<boolean> {
  const { db } = mongoose.connection;
  // eslint-disable-next-line no-restricted-syntax -- Collection name metadata only, no raw driver operations.
  if (!db || mongoose.models.User?.collection.name !== USER_VIEW) return false;
  /* Without the right to list everything, a login still sees what it may read. */
  const options = { nameOnly: true, authorizedCollections: true };
  return !(await db.listCollections({ name: USER_VIEW }, options).hasNext());
}
