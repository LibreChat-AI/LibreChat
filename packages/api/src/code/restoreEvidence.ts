import { isUint8Array } from 'node:util/types';
import { createHash, verify } from 'node:crypto';
import { isRestoreEvidencePin, restoreBindingEvidenceIdentity } from '@librechat/data-schemas';
import type { RestoreBindingEvidence, RestoreBindingGrant } from '@librechat/data-schemas';
import type { KeyObject } from 'node:crypto';

export type RestorePairing = Readonly<{
  tenantId: string;
  workerId: string;
  workerIdentityId: string;
  pairingGeneration: number;
  checkoutIncarnation: string;
  workspace: string;
}>;

export type RestoreEvidenceEnvelope = Readonly<{ digest: string; signature: Uint8Array }>;

/** Open the v1 bridge handoff. The caller supplies a pinned public key, the private pending
 * challenge nonce for the grant, and a current, owner-scoped pairing and checkout enrollment
 * resolved under effective and deployment policy. None may come from the envelope, a generic
 * bearer, saved selectors, or the request. Missing live inputs must fail closed. */
export function verifyRestoreBindingEvidence({
  key,
  nonce,
  pairing,
  envelope,
  grant,
}: {
  key: KeyObject;
  nonce: string;
  pairing: RestorePairing | null;
  envelope: RestoreEvidenceEnvelope;
  grant: RestoreBindingGrant;
}): RestoreBindingEvidence | null {
  const { request } = grant;
  const { scope, expected, selection, intent } = request;
  const { digest, signature } = envelope;
  if (
    pairing == null ||
    key.type !== 'public' ||
    key.asymmetricKeyType !== 'ed25519' ||
    !isRestoreEvidencePin(nonce) ||
    !isRestoreEvidencePin(digest) ||
    !isUint8Array(signature) ||
    signature.byteLength !== 64 ||
    !pairing.workerIdentityId ||
    !pairing.checkoutIncarnation ||
    !Number.isSafeInteger(pairing.pairingGeneration) ||
    pairing.pairingGeneration < 0 ||
    pairing.tenantId !== scope.tenantId ||
    pairing.workerId !== expected.lane.worker ||
    pairing.workspace !== selection.workspaceId
  ) {
    return null;
  }
  const id = createHash('sha256')
    .update(
      JSON.stringify([
        'restore-pairing/v1',
        pairing.tenantId,
        pairing.workerId,
        pairing.workerIdentityId,
        pairing.pairingGeneration,
      ]),
    )
    .digest('hex');
  if (id !== expected.lane.pairing || id !== request.target.pairing) return null;

  const identity = restoreBindingEvidenceIdentity(grant);
  const join = [
    nonce,
    identity.fingerprint,
    identity.holder,
    identity.epoch,
    scope.user,
    scope.tenantId,
    identity.operation,
    id,
    pairing.checkoutIncarnation,
    pairing.workspace,
    intent.selector,
  ];
  const payload = Buffer.from(
    JSON.stringify(['librechat/code-api/restore-binding-evidence/v1', join, digest]),
  );
  return verify(null, payload, key, signature) ? { ...identity, pin: digest } : null;
}
