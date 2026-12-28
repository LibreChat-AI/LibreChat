import { Types } from 'mongoose';
import { randomUUID } from 'crypto';
import type { Model } from 'mongoose';
import type { ArtifactConsent, ArtifactConsentKey, IArtifactConsent } from '~/types/exhibit';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { createChannelIndexGate } from '~/methods/channelIndexes';
import { isDuplicate } from './report';

type NewConsent = Omit<ArtifactConsent, 'revision'> & { revision: string | null };

export interface ExhibitConsentMethods {
  /** What this person allows now, or null when they have allowed nothing or it has ended. */
  getArtifactConsent: (key: ArtifactConsentKey) => Promise<ArtifactConsent | null>;
  /**
   * Takes the place of the consent with this revision, or of none. Resolves with the new revision,
   * or with null when it has been changed or taken back since, and then keeps nothing.
   */
  saveArtifactConsent: (input: ArtifactConsentKey & NewConsent) => Promise<string | null>;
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
    const now = new Date();
    const filter = { ...keyOf(key, 'getArtifactConsent'), expiresAt: { $gt: now } };
    const found = await Consent.findOne(filter)
      .select('answers revision -_id')
      .lean<ArtifactConsent>();
    if (!found) {
      return null;
    }
    const { answers, revision } = found;
    return { answers: answers.filter(({ expiresAt }) => expiresAt > now), revision };
  }

  async function saveArtifactConsent({
    answers,
    revision,
    ...key
  }: ArtifactConsentKey & NewConsent): Promise<string | null> {
    const Consent: Model<IArtifactConsent> = mongoose.models.ArtifactConsent;
    const next = randomUUID();
    const expiresAt = new Date(Math.max(...answers.map((answer) => answer.expiresAt.getTime())));
    /** An ended row can still be there and counts as none. */
    const replaced = revision ? { revision } : { expiresAt: { $lte: new Date() } };
    await ensureIndexes();
    try {
      const { matchedCount, upsertedCount } = await Consent.updateOne(
        { ...keyOf(key, 'saveArtifactConsent'), ...replaced },
        { $set: { answers, expiresAt, revision: next } },
        { upsert: !revision, runValidators: true },
      );
      return matchedCount + upsertedCount > 0 ? next : null;
    } catch (error) {
      if (isDuplicate(error)) {
        return null;
      }
      throw error;
    }
  }

  async function deleteArtifactConsent(key: ArtifactConsentKey): Promise<boolean> {
    const Consent: Model<IArtifactConsent> = mongoose.models.ArtifactConsent;
    const { deletedCount } = await Consent.deleteMany(keyOf(key, 'deleteArtifactConsent'));
    return deletedCount > 0;
  }

  return { getArtifactConsent, saveArtifactConsent, deleteArtifactConsent };
}
