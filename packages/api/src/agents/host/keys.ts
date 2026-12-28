import { createHash } from 'node:crypto';
import { deriveUsageKey } from '@librechat/data-schemas';
import type { RunKeys } from './context';
import { deriveTextKey } from '~/protection/private/crypto';
import { getRunGrant } from './context';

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

export const readUsageKey = (): string | Buffer | undefined =>
  getRunGrant()?.keys.usage ?? credentialsKey();

export function readActorKey(): Buffer {
  const lent = getRunGrant()?.keys.actor;
  if (lent) return lent;
  const key = credentialsKey();
  if (!key) throw new Error('CREDS_KEY is required for durable event actor execution');
  return deriveActorKey(key);
}
