import type { mongo } from 'mongoose';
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

type Db = mongo.Db;

const VIEW_ON = 'users';
const leaveOut = (names: string[]) => [
  { $project: Object.fromEntries(names.map((name) => [name, 0])) },
];
const isWithin = (name: string, parent: string): boolean => name.startsWith(`${parent}.`);

interface StoredView {
  viewOn?: unknown;
  pipeline?: unknown;
}

/** The view as the database has it. Asking takes the right to list all collections. */
async function findUserView(db: Db): Promise<StoredView | undefined> {
  const [view] = await db.listCollections({ name: USER_VIEW }, { nameOnly: false }).toArray();
  return view && 'options' in view ? view.options : view && {};
}

/** The fields a view leaves out, or nothing where it does more or less than that. */
function readHidden({ viewOn, pipeline }: StoredView): string[] | undefined {
  if (viewOn !== VIEW_ON || !Array.isArray(pipeline) || pipeline.length !== 1) return;
  const { $project: fields, ...others }: Record<string, unknown> = pipeline[0] ?? {};
  if (!fields || typeof fields !== 'object' || Object.keys(others).length > 0) return;
  const entries = Object.entries(fields);
  return entries.every(([, shown]) => shown === 0) ? entries.map(([name]) => name) : undefined;
}

/**
 * What this version leaves out, and what the view already did: a later version may have more
 * secrets. Nothing inherited hides a field that runs need. MongoDB takes no field together with
 * one inside it, so only the outer one is named.
 */
export function mergeHidden(
  own: readonly string[],
  inherited: readonly string[],
  needed: Iterable<string>,
): string[] {
  const kept = [...needed];
  const names = [
    ...own,
    ...inherited.filter((name) => !kept.some((shown) => shown === name || isWithin(shown, name))),
  ];
  return [...new Set(names)].filter((name) => !names.some((other) => isWithin(name, other)));
}

const NAMESPACE_EXISTS = 48;
const NAMESPACE_NOT_FOUND = 26;
const UNSUPPORTED = 303;

const codeOf = (error: unknown) => (error as { code?: number }).code;

/** Each attempt loses only to another server that made the view in the same moment. */
const ATTEMPTS = 5;
/** How long a view that another server creates may look like a collection. */
const SETTLE_MS = 100;

/** Drops the view. Another server may have done so first. */
async function dropUserView(db: Db): Promise<void> {
  try {
    await db.dropCollection(USER_VIEW);
  } catch (error) {
    if (codeOf(error) !== NAMESPACE_NOT_FOUND) throw error;
  }
}

/** Creates the view, or adds what this version leaves out to the one that is there. */
export async function buildUserView(mongoose: typeof import('mongoose')): Promise<void> {
  const { db } = mongoose.connection;
  if (!db) throw new Error('The database is not connected');
  let hidden = listHiddenUserFields();
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      await db.createCollection(USER_VIEW, { viewOn: VIEW_ON, pipeline: leaveOut(hidden) });
      return;
    } catch (error) {
      if (codeOf(error) !== NAMESPACE_EXISTS) throw error;
    }
    const stored = await findUserView(db);
    /** Dropped by another server since. */
    if (!stored) continue;
    const inherited = readHidden(stored);
    hidden = mergeHidden(hidden, inherited ?? [], KEPT);
    const isCurrent =
      inherited?.length === hidden.length && hidden.every((name) => inherited.includes(name));
    if (isCurrent) return;
    try {
      await db.command({ collMod: USER_VIEW, viewOn: VIEW_ON, pipeline: leaveOut(hidden) });
      return;
    } catch (error) {
      if (codeOf(error) !== UNSUPPORTED || attempt === ATTEMPTS) throw error;
    }
    /**
     * Amazon DocumentDB has views and cannot change one, so it is dropped and made again. Until it
     * is back, a run finds no user. Another server may put its own view here first, so the next
     * attempt compares that one with all that was left out so far. Only a view is ever dropped: one
     * that is just being created looks like a collection for a moment, and is read again.
     */
    if (stored.viewOn == null) {
      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    } else {
      await dropUserView(db);
    }
  }
  throw new Error(`Other servers dropped the view ${USER_VIEW} ${ATTEMPTS} times`);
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
    if (codeOf(error) !== UNAUTHORIZED) throw error;
  }
  mongoose.deleteModel('User');
  mongoose.model<IUser>('User', userSchema, USER_VIEW);
}

/**
 * Names what keeps this process from reading users through the view: that it is not there, that
 * it leaves out too little for this version or a field it needs, or that its login may not look.
 */
export async function findUserViewGap(
  mongoose: typeof import('mongoose'),
): Promise<string | undefined> {
  const { db } = mongoose.connection;
  // eslint-disable-next-line no-restricted-syntax -- Collection name only, no raw driver operations.
  if (!db || mongoose.models.User?.collection.name !== USER_VIEW) return;
  let view: StoredView | undefined;
  try {
    view = await findUserView(db);
  } catch (error) {
    if (codeOf(error) !== UNAUTHORIZED) throw error;
    return `the right listCollections to check the view ${USER_VIEW}`;
  }
  if (!view) return `the view ${USER_VIEW}`;
  const fields = readHidden(view) ?? [];
  const isHidden = (name: string) =>
    fields.some((field) => field === name || isWithin(name, field));
  const wrong = [
    ...listHiddenUserFields().filter((name) => !isHidden(name)),
    ...[...KEPT].filter(isHidden),
  ];
  return wrong.length > 0 ? `the current view ${USER_VIEW} (${wrong.join(', ')})` : undefined;
}
