import { z } from 'zod';
import type { TArtifactBuildError, TArtifactEmbed, TArtifactEmbeds } from 'librechat-data-provider';
import type { ArtifactEmbed } from '@librechat/data-schemas';

/** More than any setting allows, so that what is read at all has an end. */
const MOST = 50;
const MAX_ERRORS = 10;
const MAX_MESSAGE = 200;

const embedSchema = z
  .object({
    artifact: z.string().regex(/^artifact_[\w-]{1,64}$/, 'is not the id of an artifact'),
    version: z.union([z.number().int().min(1), z.literal('newest')]),
    live: z.boolean().optional(),
  })
  .strict();

/** The name is a part of an address and of an attribute of the page. */
const embedsSchema = z
  .record(z.string().regex(/^[a-z]\w{0,63}$/i), embedSchema)
  .refine((embeds) => Object.keys(embeds).length <= MOST, `names more than ${MOST} artifacts`);

export type EmbedsRefused = {
  ok: false;
  error: { code: 'invalid_embeds'; errors: TArtifactBuildError[] };
};
export type EmbedsParsed = { ok: true; value: TArtifactEmbeds } | EmbedsRefused;

export const refuseEmbeds = (messages: string[]): EmbedsRefused => ({
  ok: false,
  error: {
    code: 'invalid_embeds',
    errors: messages.slice(0, MAX_ERRORS).map((message) => ({
      code: 'invalid_embed',
      message: message.slice(0, MAX_MESSAGE),
    })),
  },
});

/** Reads the artifacts that a page shows. Every problem names the place it is at. */
export function parseEmbeds(input: unknown): EmbedsParsed {
  const parsed = embedsSchema.safeParse(input);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : refuseEmbeds(
        parsed.error.issues.map(
          ({ path, message }) => `${['embeds', ...path].join('.')}: ${message}`,
        ),
      );
}

const keyOf = ({ name, artifactId, version, live }: ArtifactEmbed): string =>
  JSON.stringify([name, artifactId, version, live === true]);

/** Those that are not among the ones a page already has, exactly as they are. */
export function changedEmbeds(
  embeds: readonly ArtifactEmbed[],
  kept: readonly ArtifactEmbed[] = [],
): ArtifactEmbed[] {
  const before = new Set(kept.map(keyOf));
  return embeds.filter((embed) => !before.has(keyOf(embed)));
}

export const writeEmbeds = (embeds: TArtifactEmbeds): ArtifactEmbed[] =>
  Object.entries(embeds).map(([name, { artifact, version, live }]) => ({
    name,
    artifactId: artifact,
    ...(version !== 'newest' && { version }),
    ...(live && { live }),
  }));

export const readEmbeds = (embeds: readonly ArtifactEmbed[]): TArtifactEmbeds =>
  Object.fromEntries(
    embeds.map(({ name, artifactId, version, live }): [string, TArtifactEmbed] => [
      name,
      { artifact: artifactId, version: version ?? 'newest', ...(live && { live }) },
    ]),
  );
