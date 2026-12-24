import type { AllMethods, AppConfig, ArtifactEmbed, ArtifactKind } from '@librechat/data-schemas';
import type { CapabilityUser } from '~/middleware/capabilities';
import type { CheckArtifactAccess } from '../access';
import type { EmbedsRefused } from './declare';
import { embedSettingsOf } from './settings';
import { refuseEmbeds } from './declare';

/** Why these artifacts may not be shown on a page, or nothing. */
export type ReviewEmbeds = (
  author: { user: CapabilityUser; config: AppConfig },
  kind: ArtifactKind,
  embeds: readonly ArtifactEmbed[],
  /** Those that the page already has. One that stays as it is needs nothing. */
  kept?: readonly ArtifactEmbed[],
) => Promise<EmbedsRefused | { ok: false; error: { code: 'embeds_disabled' } } | undefined>;

/**
 * Whoever puts an artifact into a page has to be able to open it. That gives nobody else access:
 * each person sees only what they may open themselves.
 */
export function createEmbedReview({
  db,
  check,
}: {
  db: Pick<AllMethods, 'getArtifactSnapshot'>;
  check: CheckArtifactAccess;
}): ReviewEmbeds {
  return async ({ user, config }, kind, embeds, kept = []) => {
    const keyOf = ({ name, artifactId, version, live }: ArtifactEmbed): string =>
      JSON.stringify([name, artifactId, version, live === true]);
    const before = new Set(kept.map(keyOf));
    const changed = embeds.filter((embed) => !before.has(keyOf(embed)));
    if (changed.length === 0) {
      return undefined;
    }
    const { enabled, maxPerPage } = embedSettingsOf(config);
    if (!enabled) {
      return { ok: false, error: { code: 'embeds_disabled' } };
    }
    if (kind !== 'html' && kind !== 'react') {
      return refuseEmbeds(['embeds: only an artifact of the kind html or react can show others']);
    }
    if (embeds.length > maxPerPage) {
      return refuseEmbeds([`embeds: names more than ${maxPerPage} artifacts`]);
    }
    const mayShow = async ({ artifactId, version }: ArtifactEmbed): Promise<boolean> => {
      const found = await db.getArtifactSnapshot(artifactId, version);
      return found !== null && (await check(user, found.artifact._id.toString(), 'content')).ok;
    };
    const allowed = await Promise.all(changed.map(mayShow));
    const missing = changed.filter((_embed, index) => !allowed[index]);
    return missing.length === 0
      ? undefined
      : refuseEmbeds(
          missing.map(
            ({ name }) =>
              `embeds.${name}: there is no such artifact or version, or you may not open it`,
          ),
        );
  };
}
