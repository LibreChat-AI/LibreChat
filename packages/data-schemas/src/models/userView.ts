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
const UNSUPPORTED = 303;

const codeOf = (error: unknown) => (error as { code?: number }).code;

/** Attempts to read a view that another server is creating, which looks like a collection until then. */
const ATTEMPTS = 5;
const SETTLE_MS = 100;

/** Runs work that no other server does at the same time. `fence` fails once that no longer holds. */
type Exclusive = (work: (fence: () => Promise<void>) => Promise<void>) => Promise<void>;

/** Creates the view. False if there is one already. */
async function createUserView(db: Db, hidden: string[]): Promise<boolean> {
  try {
    await db.createCollection(USER_VIEW, { viewOn: VIEW_ON, pipeline: leaveOut(hidden) });
    return true;
  } catch (error) {
    if (codeOf(error) !== NAMESPACE_EXISTS) throw error;
    return false;
  }
}

/** What the view has to leave out, or nothing where it already does exactly that. */
function planHidden(own: string[], stored: StoredView): string[] | undefined {
  const inherited = readHidden(stored);
  const hidden = mergeHidden(own, inherited ?? [], KEPT);
  const isCurrent =
    inherited?.length === hidden.length && hidden.every((name) => inherited.includes(name));
  return isCurrent ? undefined : hidden;
}

/**
 * Amazon DocumentDB has views and cannot change one, so it is dropped and made again. The view is
 * read and dropped by one server at a time: one of an earlier version would otherwise drop what a
 * later one just made, and bring back a field that one leaves out. Only a view is ever dropped,
 * never a collection of that name. Until it is back, a run finds no user.
 */
async function replaceUserView(db: Db, own: string[], fence: () => Promise<void>): Promise<void> {
  let hidden = own;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    if (await createUserView(db, hidden)) return;
    const stored = await findUserView(db);
    if (!stored) continue;
    if (stored.viewOn == null) {
      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
      continue;
    }
    const wanted = planHidden(hidden, stored);
    if (!wanted) return;
    hidden = wanted;
    await fence();
    await db.dropCollection(USER_VIEW);
    if (await createUserView(db, hidden)) return;
  }
  throw new Error(`${USER_VIEW} is not a view, or other servers changed it ${ATTEMPTS} times`);
}

/** Creates the view, or adds what this version leaves out to the one that is there. */
export async function buildUserView(
  mongoose: typeof import('mongoose'),
  exclusive: Exclusive,
): Promise<void> {
  const { db } = mongoose.connection;
  if (!db) throw new Error('The database is not connected');
  const own = listHiddenUserFields();
  if (await createUserView(db, own)) return;
  const hidden = planHidden(own, (await findUserView(db)) ?? {});
  if (!hidden) return;
  try {
    await db.command({ collMod: USER_VIEW, viewOn: VIEW_ON, pipeline: leaveOut(hidden) });
  } catch (error) {
    if (codeOf(error) !== UNSUPPORTED) throw error;
    await exclusive((fence) => replaceUserView(db, hidden, fence));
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
