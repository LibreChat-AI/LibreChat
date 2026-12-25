import { channelSnowflakeSchema } from 'librechat-data-provider';

export function discordChannelId(input: string, guildId: string): string | undefined {
  const value = input.trim();
  const link = /^https:\/\/discord\.com\/channels\/([1-9]\d{0,19})\/([1-9]\d{0,19})\/?$/.exec(
    value,
  );
  if (link && link[1] !== guildId) return;
  const parsed = channelSnowflakeSchema.safeParse(link ? link[2] : value);
  return parsed.success ? parsed.data : undefined;
}
