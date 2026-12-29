import { createHash } from 'node:crypto';
import { deriveUsageKey } from '@librechat/data-schemas';
import type { UserTextKeyMethods } from '@librechat/data-schemas';
import type { OwnerTextFactory } from '~/protection/private/owner';
import type { TextPurpose } from '~/protection/private/keys';
import type { RunKeys } from './context';
import { createUserTextKeys, derivePurposeKey } from '~/protection/private/keys';
import { createOwnerText } from '~/protection/private/owner';
import { deriveTextKey } from '~/protection/private/crypto';
import { getRunGrant, getRunSecrets } from './context';

const deriveActorKey = (credentialsKey: string): Buffer =>
  createHash('sha256')
    .update('librechat:event-actor:suspension:v1')
    .update('\0')
    .update(credentialsKey)
    .digest();

/** What the web process sends with a run, for the tenant the run belongs to. */
export function deriveRunKeys(credentialsKey: string, tenantId: string | undefined): RunKeys {
  return {
    text: deriveTextKey(credentialsKey),
    usage: deriveUsageKey(credentialsKey, tenantId ?? null),
    actor: deriveActorKey(credentialsKey),
  };
}

const credentialsKey = (): string | undefined => process.env.CREDS_KEY || undefined;

/** Seals private text: the run's own key where one was handed over, else the deployment's. */
export const readTextKey = (): string | Buffer | undefined =>
  getRunGrant()?.keys.text ?? credentialsKey();

/** Nothing where the person has no key, or none that opens. Fails where that cannot be found out. */
export type TextKeyReader = (userId: string, purpose: TextPurpose) => Promise<Buffer | undefined>;

/** Finds a person's key for one purpose. The web process does so for a run, and for its user only. */
export function createTextKeyReader(store: UserTextKeyMethods): TextKeyReader {
  const keys = createUserTextKeys({ store, getKey: () => credentialsKey() ?? '' });
  return async (userId, purpose) => {
    const run = getRunSecrets();
    if (run) return run.textKey(purpose);
    const key = await keys.find(userId);
    return key && derivePurposeKey(key, purpose);
  };
}

/** Seals and opens what is kept for a person, in this process and in one that runs agents for it. */
export function createOwnerTextFactory(
  purpose: TextPurpose,
  store: UserTextKeyMethods,
): OwnerTextFactory {
  const findKey = createTextKeyReader(store);
  return (userId) => createOwnerText(readTextKey(), () => findKey(userId, purpose));
}

export const readUsageKey = (): string | Buffer | undefined =>
  getRunGrant()?.keys.usage ?? credentialsKey();

export function readActorKey(): Buffer {
  const lent = getRunGrant()?.keys.actor;
  if (lent) return lent;
  const key = credentialsKey();
  if (!key) throw new Error('CREDS_KEY is required for durable event actor execution');
  return deriveActorKey(key);
}
