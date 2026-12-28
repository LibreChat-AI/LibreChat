import { logger } from '@librechat/data-schemas';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChannelRunAudience } from '@librechat/data-schemas';
import { getSafeErrorMetadata } from '~/utils/errors';

/** What a run may do with the access of the person it acts for. */
export interface OwnAccessRules {
  /** Whether the run may use it. A run told no is stopped and marked by then. */
  allow: () => Promise<boolean>;
  /** Who can read the answer in a channel; undefined for a run that is in no channel. */
  findAudience?: () => Promise<ChannelRunAudience | undefined>;
  /** The stored MCP servers the person has not only for themselves. */
  findSharedServers?: () => Promise<ReadonlySet<string>>;
}

/**
 * What a resumed channel run does about a checkout other than its own: `legacy` goes on in the one
 * from before the update, `unrecorded` ends instead of going on without the files of the pause.
 */
export type ResumeCheckoutMode = 'legacy' | 'unrecorded';

interface Scope extends OwnAccessRules {
  allowed?: Promise<boolean>;
  audience?: { value: ChannelRunAudience | undefined };
  resumeCheckout?: ResumeCheckoutMode;
  sharedServers?: Promise<ReadonlySet<string>>;
  refused?: boolean;
  unchecked?: OwnAccessUncheckedError;
  stops: Set<(failure?: OwnAccessUncheckedError) => void>;
}

/** Set for the runs of an API key; every other request uses the person's access as before. */
const scope = new AsyncLocalStorage<Scope>();

/** A run that others can read was about to use what belongs to its person. */
export class OwnAccessRefusedError extends Error {
  readonly code = 'own_access_refused';
  constructor() {
    super('This run may not use the personal access of the user');
    this.name = 'OwnAccessRefusedError';
  }
}

/** Whether the run may use its person's access could not be found out. */
export class OwnAccessUncheckedError extends Error {
  readonly code = 'own_access_unchecked';
  constructor(cause: unknown) {
    super('Could not check what this run may use. Please try again.', { cause });
    this.name = 'OwnAccessUncheckedError';
  }
}

/** A run that cannot be checked ends with this error instead of going on without the tool. */
function endUnchecked(current: Scope, cause: unknown): OwnAccessUncheckedError {
  logger.error('[ownAccess] Could not check what a run may use', getSafeErrorMetadata(cause));
  const failure = (current.unchecked ??= new OwnAccessUncheckedError(cause));
  for (const stop of current.stops) stop(failure);
  return failure;
}

/**
 * Call before using a sign-in, a saved key, a connected computer or a lasting code workspace of the
 * person a run acts for. In a channel run that others can read it throws, and that run is stopped
 * and made private by then, whether or not a caller catches the error. When the answer cannot be
 * found out, the run is stopped with that error instead. Everywhere else it does nothing.
 */
export async function requireOwnAccess(): Promise<void> {
  const current = scope.getStore();
  if (!current) return;
  current.allowed ??= current.allow();
  try {
    if (await current.allowed) return;
  } catch (error) {
    // Not remembered: a caller outside of a run asks again at its next use.
    current.allowed = undefined;
    throw endUnchecked(current, error);
  }
  current.refused = true;
  for (const stop of current.stops) stop();
  throw new OwnAccessRefusedError();
}

/**
 * Stops the run through `stop` once it is refused its person's access, or cannot be checked for it,
 * or now if that happened already. `stop` gets the error in the second case only.
 */
export function onOwnAccessRefused(stop: (failure?: OwnAccessUncheckedError) => void): void {
  const current = scope.getStore();
  if (!current) return;
  current.stops.add(stop);
  if (current.refused || current.unchecked) stop(current.unchecked);
}

/** Reads once who can read the answer of this run. A failed lookup throws, and the next asks again. */
export async function loadRunAudience(): Promise<ChannelRunAudience | undefined> {
  const current = scope.getStore();
  if (!current?.findAudience) return undefined;
  current.audience ??= { value: await current.findAudience() };
  return current.audience.value;
}

/**
 * Who can read the answer of this run in a channel, undefined when it is in none. For code that
 * cannot wait: it throws when the lookup of `loadRunAudience` failed, so that a run is never taken
 * for one outside of a channel by mistake.
 */
export function getRunAudience(): ChannelRunAudience | undefined {
  const current = scope.getStore();
  if (!current?.findAudience) return undefined;
  if (!current.audience) throw new Error('The audience of this run is not known');
  return current.audience.value;
}

/** Whether this is a channel run that others than its person can read. A failed lookup throws. */
export async function isPublicChannelRun(): Promise<boolean> {
  return (await loadRunAudience()) === 'everyone';
}

/** Whether a stored MCP server is the person's alone, asked only in the runs of an API key. */
export async function isOwnServer(id: string | undefined): Promise<boolean> {
  const current = scope.getStore();
  if (!current?.findSharedServers) return false;
  try {
    const shared = await (current.sharedServers ??= current.findSharedServers());
    return !id || !shared.has(id);
  } catch (error) {
    current.sharedServers = undefined;
    throw endUnchecked(current, error);
  }
}

/** Whether this run has to ask before it uses its person's access. */
export function isAccessChecked(): boolean {
  return scope.getStore() != null;
}

/** Records how a resumed channel run resolves its paused checkout. */
export function setResumeCheckout(mode: ResumeCheckoutMode): void {
  const current = scope.getStore();
  if (current) current.resumeCheckout = mode;
}

/** How this resumed channel run resolves its paused checkout, if set. */
export function getResumeCheckout(): ResumeCheckoutMode | undefined {
  return scope.getStore()?.resumeCheckout;
}

/** Runs `next` with everything it starts asking `rules` before it uses the person's access. */
export function withOwnAccessCheck(rules: OwnAccessRules, next: () => void): void {
  scope.run({ ...rules, stops: new Set() }, next);
}
