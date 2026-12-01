import { z } from 'zod';
import { channelSnowflakeSchema } from '../channelProvider';

export const configureDiscordApplicationSchema = z
  .object({
    applicationId: channelSnowflakeSchema,
    name: z.string().trim().max(100).optional(),
    botToken: z.string().trim().min(1).max(512).optional(),
    clientSecret: z.string().trim().min(1).max(512).optional(),
    expectedRevision: z.uuid().optional(),
  })
  .strict()
  .refine((input) => Boolean(input.expectedRevision || (input.botToken && input.clientSecret)));

export type ConfigureDiscordApplication = z.infer<typeof configureDiscordApplicationSchema>;
