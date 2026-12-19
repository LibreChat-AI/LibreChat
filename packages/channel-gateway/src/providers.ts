import type { ProviderDescriptor } from 'librechat-data-provider';
import type { SlackEnvelope, SlackMessage } from './events';
import { normalizeMessage } from './events';

export interface SlackChannels {
  normalize(envelope: SlackEnvelope, bot: string, slackApiBase?: string): SlackMessage | null;
}

/** The gateway registers Channels only; the adapter receives no credentials or execution host. */
export const slack: ProviderDescriptor<'slack', never, SlackChannels> & {
  channels: SlackChannels;
} = {
  name: 'slack',
  channels: { normalize: normalizeMessage },
};
