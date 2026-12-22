import type { ConfirmationReceipt } from '~/models/discord/application';
import { createApplicationModel } from '~/models/discord/application';
import { createConsentModel } from '~/models/discord/consent';
import { readServerTime } from './clock';

const writeConcern = { w: 'majority', j: true } as const;

/** The application CAS elects a confirmation before closing the manifest. Any caller
 * can finish that decision before changing the registration or rotating credentials. */
export async function finishDiscordConfirmation(
  db: typeof import('mongoose'),
  partition: { _id: string; tenantId: string | null },
  receipt: ConfirmationReceipt,
): Promise<void> {
  const { linkId, revision, generation, eventId, leaseUntil, expiresAt, token } = receipt;
  const epoch = receipt.epoch ?? 0;
  const key = {
    tenantId: partition.tenantId,
    applicationId: partition._id,
    linkId,
    revision,
    registrationGeneration: generation,
    state: 'accepted' as const,
    ...(epoch === 0
      ? { $or: [{ confirmationEpoch: { $exists: false } }, { confirmationEpoch: 0 }] }
      : { confirmationEpoch: epoch }),
  };
  const now = await readServerTime(db);
  let activated = false;
  if (leaseUntil > now && expiresAt > now) {
    const result = await createConsentModel(db).updateOne(
      { ...key, expiresAt: { $gt: now } },
      {
        $set: { state: 'active', confirmedBy: eventId, revision: token, expiresAt },
        $inc: { confirmationEpoch: 1 },
      },
      { writeConcern },
    );
    activated = result.matchedCount === 1;
  }
  if (!activated) {
    // Advance the consent epoch before releasing an unactivated receipt (expired lease,
    // expired active-consent horizon, or expired ticket) so a paused helper that read
    // an earlier clock cannot later activate this revision with stale authority.
    await createConsentModel(db).updateOne(
      key,
      { $inc: { confirmationEpoch: 1 } },
      { writeConcern },
    );
  }
  // A stale helper cannot clear another confirmation or repeat a completed revision.
  await createApplicationModel(db).updateOne(
    { ...partition, 'confirmation.token': token },
    { $unset: { confirmation: '' } },
    { writeConcern },
  );
}
