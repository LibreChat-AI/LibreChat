import { Types } from 'mongoose';
import type { Model } from 'mongoose';
import type { ArtifactConsent, ArtifactConsentKey, IArtifactConsent } from '~/types/exhibit';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { createChannelIndexGate } from '~/methods/channelIndexes';
import { isDuplicate } from './report';

export interface ExhibitConsentMethods {
  /** What this person allows now, or null when they have allowed nothing or it has ended. */
  getArtifactConsent: (key: ArtifactConsentKey) => Promise<ArtifactConsent | null>;
  /** Takes the place of what they allowed before. */
  saveArtifactConsent: (input: ArtifactConsentKey & ArtifactConsent) => Promise<void>;
  /** Whether there was anything to take back. */
  deleteArtifactConsent: (key: ArtifactConsentKey) => Promise<boolean>;
}

export function createExhibitConsentMethods(
  mongoose: typeof import('mongoose'),
): ExhibitConsentMethods {
  /** Names the partition, as a query without a tenant would find the rows of all tenants. */
  const keyOf = ({ artifactId, user }: ArtifactConsentKey, operation: string) => ({
    ...tenantPartitionFilter(operation),
    artifactId,
    user: new Types.ObjectId(user),
  });

  /** Without the unique index, two first answers would make two rows, and only one would be taken back. */
  const ensureIndexes = createChannelIndexGate(() => [mongoose.models.ArtifactConsent]);

  async function getArtifactConsent(key: ArtifactConsentKey): Promise<ArtifactConsent | null> {
    const Consent: Model<IArtifactConsent> = mongoose.models.ArtifactConsent;
    /** The database removes an ended row with a delay. */
    const filter = { ...keyOf(key, 'getArtifactConsent'), expiresAt: { $gt: new Date() } };
    const found = await Consent.findOne(filter)
      .select('publishers calls declined expiresAt -_id')
      .lean<ArtifactConsent>();
    if (!found) {
      return null;
    }
    const { publishers, calls, declined, expiresAt } = found;
    return { publishers, calls, declined, expiresAt };
  }

  async function saveArtifactConsent({
    publishers,
    calls,
    declined,
    expiresAt,
    ...key
  }: ArtifactConsentKey & ArtifactConsent): Promise<void> {
    const Consent: Model<IArtifactConsent> = mongoose.models.ArtifactConsent;
    const save = () =>
      Consent.updateOne(
        keyOf(key, 'saveArtifactConsent'),
        { $set: { publishers, calls, declined, expiresAt } },
        { upsert: true, runValidators: true },
      );
    await ensureIndexes();
    try {
      await save();
    } catch (error) {
      if (!isDuplicate(error)) {
        throw error;
      }
      /** Two first answers at once: one made the row, which the other now finds. */
      await save();
    }
  }

  async function deleteArtifactConsent(key: ArtifactConsentKey): Promise<boolean> {
    const Consent: Model<IArtifactConsent> = mongoose.models.ArtifactConsent;
    const { deletedCount } = await Consent.deleteMany(keyOf(key, 'deleteArtifactConsent'));
    return deletedCount > 0;
  }

  return { getArtifactConsent, saveArtifactConsent, deleteArtifactConsent };
}
