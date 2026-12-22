import { z } from 'zod';
import { channelSnowflakeSchema } from './channelProvider';

export const discordKeyManifest = z.strictObject({
  version: z.literal(1),
  issuedAt: z.number().int().safe(),
  expiresAt: z.number().int().safe(),
  signatureToleranceSeconds: z.number().int().min(1).max(300),
  maxBodyBytes: z.number().int().min(1024).max(262144),
  applications: z
    .array(
      z.strictObject({
        id: channelSnowflakeSchema,
        key: z.string().regex(/^[0-9a-f]{64}$/i),
      }),
    )
    .max(4096),
  /** Every eligible application is listed, so an unknown id is not a registered application. */
  complete: z.boolean().optional(),
  /** Least time between two re-reads for an unknown id. */
  rereadIntervalMs: z.number().int().min(100).max(60_000).optional(),
  /** How long one delivery waits for that re-read before the API verifies it instead. */
  rereadWaitMs: z.number().int().min(0).max(2900).optional(),
});

export const discordSignedManifest = z.strictObject({
  payload: z
    .string()
    .min(1)
    .max(512 * 1024),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
});
