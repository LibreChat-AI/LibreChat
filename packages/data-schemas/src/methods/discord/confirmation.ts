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
  const now = await readServerTime(db);
  if (leaseUntil > now && expiresAt > now) {
    await createConsentModel(db).updateOne(
      {
        tenantId: partition.tenantId,
        applicationId: partition._id,
        linkId,
        revision,
        registrationGeneration: generation,
        state: 'accepted',
        expiresAt: { $gt: now },
      },
      { $set: { state: 'active', confirmedBy: eventId, revision: token, expiresAt } },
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
