import { z } from 'zod';
import type { AgentChannelMethods, AgentChannelRecord } from '@librechat/data-schemas';
import type { SlackWorkspaceFetch } from './workspaces';
import { isValidTimezone } from '~/schedules/cadence';
import { readSlackJSON } from './workspaces';

/** What Slack says about an account right now. Reading it needs optional scopes of the app. */
export interface SlackProfile {
  /** Chosen by the account's owner, so it proves nothing. Needs `users:read`. */
  name?: string;
  /**
   * Only an address Slack confirmed, of a full member of the channel's own workspace. Needs
   * `users:read.email` as well.
   */
  email?: string;
  /** The IANA time zone the account is set to. Needs `users:read`. */
  timezone?: string;
  /** Why there is no email, for the log. */
  missing?: string;
}

export type SlackProfileReader = (
  channel: Pick<AgentChannelRecord, 'channelId' | 'revision'>,
  externalUserId: string,
) => Promise<SlackProfile>;

export interface SlackProfileDependencies {
  channels: Pick<AgentChannelMethods, 'getActiveAgentChannel'>;
  decrypt: (token: string) => Promise<string>;
  fetch?: SlackWorkspaceFetch;
  now?: () => number;
}

/** How long a changed address can go unnoticed. Each run asks several times, Slack once. */
export const SLACK_PROFILE_CACHE_MS: number = 5 * 60 * 1000;
/** An answer without an email may only lack a scope, so a scope added soon counts. */
export const SLACK_NAME_CACHE_MS: number = 30 * 1000;
const CACHE_ENTRIES = 2000;
/** A person waits for both uses: the page that links an account, and their message's admission. */
const TIMEOUT_MS = 5000;
const RESPONSE_BYTES = 256 * 1024;
const NAME_CHARS = 80;

const errorSchema = z.object({ ok: z.literal(false), error: z.string().regex(/^[a-z_]{1,64}$/) });
const userSchema = z.object({
  ok: z.literal(true),
  user: z.object({
    id: z.string(),
    team_id: z.string().optional(),
    tz: z.string().nullish(),
    deleted: z.boolean().optional(),
    is_bot: z.boolean().optional(),
    is_restricted: z.boolean().optional(),
    is_ultra_restricted: z.boolean().optional(),
    is_stranger: z.boolean().optional(),
    is_email_confirmed: z.boolean().optional(),
    enterprise_user: z
      .object({ id: z.string().optional(), teams: z.array(z.string()).optional() })
      .optional(),
    profile: z
      .object({
        real_name: z.string().nullish(),
        email: z.string().nullish(),
      })
      .optional(),
  }),
});
type SlackUser = z.infer<typeof userSchema>['user'];

function toName({ profile }: SlackUser): string | undefined {
  return (
    profile?.real_name
      ?.replace(/[\p{Cc}\p{Cf}]/gu, '')
      .trim()
      .slice(0, NAME_CHARS) || undefined
  );
}

function toEmail(user: SlackUser, teamId: string): Pick<SlackProfile, 'email' | 'missing'> {
  const { enterprise_user: enterprise, profile } = user;
  if (user.deleted || user.is_bot) return { missing: 'not_a_person' };
  if (user.is_restricted || user.is_ultra_restricted) return { missing: 'guest' };
  /** Someone else's workspace vouches for the address of a person in a channel shared with it. */
  if (user.is_stranger || (user.team_id !== teamId && !enterprise?.teams?.includes(teamId)))
    return { missing: 'other_workspace' };
  if (!profile?.email?.trim()) return { missing: 'no_email' };
  if (user.is_email_confirmed !== true) return { missing: 'unconfirmed' };
  return { email: profile.email };
}

/** Reads a Slack account with the channel's own bot token. Never throws: no answer, no email. */
export function createSlackProfileReader({
  channels,
  decrypt,
  fetch: send = fetch,
  now = Date.now,
}: SlackProfileDependencies): SlackProfileReader {
  const known = new Map<string, { profile: SlackProfile; until: number }>();

  async function ask(channelId: string, externalUserId: string): Promise<SlackProfile> {
    const channel = await channels.getActiveAgentChannel(channelId);
    const teamId = channel?.type === 'slack' ? channel.slack?.teamId : undefined;
    if (!teamId || !channel?.encryptedBotToken) return { missing: 'channel_unavailable' };
    const response = await send('https://slack.com/api/users.info', {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${await decrypt(channel.encryptedBotToken)}` },
      body: new URLSearchParams({ user: externalUserId }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return { missing: 'slack_unavailable' };
    const body = await readSlackJSON(response, RESPONSE_BYTES);
    const refused = errorSchema.safeParse(body);
    if (refused.success) return { missing: refused.data.error };
    const { user } = userSchema.parse(body);
    if (user.id !== externalUserId && user.enterprise_user?.id !== externalUserId)
      return { missing: 'other_account' };
    const scopes = response.headers
      .get('x-oauth-scopes')
      ?.split(',')
      .map((scope) => scope.trim());
    const address = toEmail(user, teamId);
    return {
      name: toName(user),
      ...(user.tz && isValidTimezone(user.tz) && { timezone: user.tz }),
      ...(address.missing === 'no_email' && scopes != null && !scopes.includes('users:read.email')
        ? { missing: 'missing_scope' }
        : address),
    };
  }

  return async ({ channelId, revision }, externalUserId) => {
    const key = JSON.stringify([channelId, revision, externalUserId]);
    const hit = known.get(key);
    if (hit && hit.until > now()) return hit.profile;
    known.delete(key);
    const profile = await ask(channelId, externalUserId).catch(
      (): SlackProfile => ({ missing: 'slack_unavailable' }),
    );
    /** A failure is not kept, so an outage that is over counts at once. */
    if (profile.email || profile.name || profile.timezone) {
      const [oldest] = known.keys();
      if (known.size >= CACHE_ENTRIES && oldest) known.delete(oldest);
      const lifetime = profile.email ? SLACK_PROFILE_CACHE_MS : SLACK_NAME_CACHE_MS;
      known.set(key, { profile, until: now() + lifetime });
    }
    return profile;
  };
}
