import { runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type { AgentChannelMethods, AgentChannelRecord } from '@librechat/data-schemas';
import type { SlackIdentity } from './service';

export interface SlackAppCheckDependencies {
  channels: Pick<AgentChannelMethods, 'claimSlackAppCheck' | 'settleSlackAppCheck'>;
  decrypt: (token: string) => Promise<string>;
  /** The check made at activation. Null when Slack does not name an app, throws when unreachable. */
  verify: (token: string) => Promise<SlackIdentity | null>;
  onError: (error: unknown) => void;
  now?: () => number;
}

/**
 * Asks Slack for the app of each channel with its own bot token until Slack names one. Another app
 * than the stored one is final for that token. No answer changes nothing, and Slack is asked again
 * after `retryMs`.
 */
export function createSlackAppCheck({
  channels,
  decrypt,
  verify,
  onError,
  now = Date.now,
}: SlackAppCheckDependencies): (limit: number, retryMs: number) => Promise<boolean> {
  async function check(channel: AgentChannelRecord): Promise<void> {
    const { slack, tenantId, encryptedBotToken } = channel;
    if (!slack || !encryptedBotToken) return;
    try {
      const found = await verify(await decrypt(encryptedBotToken));
      if (!found) return;
      const matches = found.appId === slack.appId && found.teamId === slack.teamId;
      await tenantStorage.run({ tenantId: tenantId || undefined }, () =>
        channels.settleSlackAppCheck(channel, matches),
      );
    } catch (error) {
      onError(error);
    }
  }

  return async (limit, retryMs) => {
    const checks: Promise<void>[] = [];
    while (checks.length < limit) {
      const at = now();
      const channel = await runAsSystem(async () => channels.claimSlackAppCheck(at, at + retryMs));
      if (!channel) break;
      checks.push(check(channel));
    }
    await Promise.all(checks);
    return checks.length < limit;
  };
}
