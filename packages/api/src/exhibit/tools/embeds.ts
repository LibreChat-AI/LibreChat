import type { TArtifactEmbeds } from 'librechat-data-provider';
import type { ArtifactOutcome, ArtifactService } from '../service';
import type { ArtifactToolRun } from './run';
import type { EmbedArgs } from './schema';
import { parseEmbeds, refuseEmbeds } from '../embed/declare';
import { embedSettingsOf } from '../embed/settings';

export const areEmbedsOn = (config: ArtifactToolRun['caller']['config'] | undefined): boolean =>
  embedSettingsOf(config).enabled;

/** As a model gives and gets them: a list, because some providers know no free keys. */
export const describeEmbeds = (embeds: TArtifactEmbeds): EmbedArgs =>
  Object.entries(embeds).map(([name, { artifact, ...embed }]) => ({
    name,
    artifact_id: artifact,
    ...embed,
  }));

/**
 * Reads what a model has written. Without a version the current one is meant, and written down: a
 * page should not change with an artifact unless somebody has said so. The service decides whether
 * the person may show each of them.
 */
export async function declareEmbeds(
  service: Pick<ArtifactService, 'open'>,
  { caller }: Pick<ArtifactToolRun, 'caller'>,
  given: EmbedArgs | undefined,
): Promise<ArtifactOutcome<TArtifactEmbeds | undefined>> {
  if (given === undefined) {
    return { ok: true, value: undefined };
  }
  const names = given.map(({ name }) => name);
  const twice = names.find((name, index) => names.indexOf(name) !== index);
  if (twice !== undefined) {
    return refuseEmbeds([`embeds: "${twice}" is there twice.`]);
  }
  const entries = await Promise.all(
    given.map(async ({ name, artifact_id: artifact, version, ...embed }) => {
      const opened =
        version === undefined ? await service.open(caller, artifact, 'content') : undefined;
      const current = opened?.ok ? opened.value.artifact.currentVersion : undefined;
      return [name, { ...embed, artifact, version: version ?? current }] as const;
    }),
  );
  const missing = entries.filter(([, { version }]) => version === undefined);
  return missing.length > 0
    ? refuseEmbeds(
        missing.map(
          ([name]) => `embeds.${name}: there is no such artifact, or the person may not open it`,
        ),
      )
    : parseEmbeds(Object.fromEntries(entries));
}
