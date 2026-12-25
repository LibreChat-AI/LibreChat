import type { AllMethods, ArtifactEmbed } from '@librechat/data-schemas';
import type { TArtifactHiddenPlace } from 'librechat-data-provider';
import type { OpenPublicLink, PublicLinkOutcome } from '../public';
import type { CheckArtifactAccess } from '../access';
import type { ArtifactCaller } from '../service';
import { embedSettingsOf } from './settings';

/** The places of a version that visitors would see empty if this person made it public. */
export type FindHiddenPlaces = (
  caller: ArtifactCaller,
  id: string,
  /** Without one, the newest. */
  number?: number,
) => Promise<PublicLinkOutcome<TArtifactHiddenPlace[]>>;

/** Asks the same as `showSlot` does when a visitor comes, for whoever is about to publish. */
export function createHiddenPlaces({
  db,
  check,
  openLink,
}: {
  db: Pick<AllMethods, 'getArtifact' | 'getArtifactLink' | 'getArtifactVersion'>;
  check: CheckArtifactAccess;
  openLink: OpenPublicLink;
}): FindHiddenPlaces {
  async function explain(
    { user }: ArtifactCaller,
    { name, artifactId, version }: ArtifactEmbed,
  ): Promise<TArtifactHiddenPlace | null> {
    const artifact = await db.getArtifact(artifactId);
    if (!artifact) {
      return { name, reason: 'not_shared' };
    }
    const id = artifact._id.toString();
    const [opened, shared] = await Promise.all([
      check(user, id, 'content'),
      check(user, id, 'share'),
    ]);
    const place = { name, ...(opened.ok && { title: artifact.title }) };
    if (!shared.ok) {
      return { ...place, reason: 'not_shared' };
    }
    const row = await db.getArtifactLink(artifactId);
    const link = row && (await openLink(row.linkId, row.revision));
    if (!link) {
      return { ...place, reason: 'no_link' };
    }
    return version === undefined || version === link.version
      ? null
      : { ...place, reason: 'other_version' };
  }

  return async (caller, id, number) => {
    const artifact = await db.getArtifact(id);
    if (!artifact) {
      return { ok: false, error: { code: 'not_found' } };
    }
    const access = await check(caller.user, artifact._id.toString(), 'share');
    if (!access.ok) {
      return access;
    }
    const version = await db.getArtifactVersion(artifact, number ?? artifact.currentVersion);
    if (!version) {
      return { ok: false, error: { code: 'version_not_found' } };
    }
    if (!embedSettingsOf(caller.config).enabled) {
      return { ok: true, value: [] };
    }
    const places = await Promise.all((version.embeds ?? []).map((embed) => explain(caller, embed)));
    return { ok: true, value: places.filter((place) => place !== null) };
  };
}
