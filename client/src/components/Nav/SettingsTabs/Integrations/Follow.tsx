import { Bell } from 'lucide-react';
import type { AdminConnection } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

export interface FollowState {
  /** The sign-in pull requests are looked up with: working, ended by the provider, or none. */
  account: 'active' | 'ended' | 'none';
  /** The connections that can deliver events here. */
  connections: readonly AdminConnection[];
  canManage: boolean;
  /** Whether the caller can install the app themself. */
  installable: boolean;
  /** Whether the deployment has an app that someone can install. */
  app: boolean;
  /** Whether the caller may connect a token in place of the app. */
  tokens: boolean;
  /** The caller's accounts that have to sign in again before they send anything. */
  lapsed?: ReadonlySet<string>;
}

/** Whether an operator suspended the connection here, so an operator can resume it here. */
export const isHeld = ({ status, operatorSuspended }: AdminConnection): boolean =>
  status !== 'active' && operatorSuspended !== false;

/**
 * What following a pull request in a chat still needs: the caller's sign-in, which answers
 * whether they may see it, and a connection that delivers its events. An install delivers for its
 * repositories; a connected account only for those an event trigger made a webhook on.
 */
export function followText(state: FollowState): TranslationKeys | null {
  const { account, connections, canManage, installable, app, tokens, lapsed } = state;
  if (account === 'ended') return 'com_ui_integrations_follow_reconnect';
  if (connections.length === 0) {
    if (!app && !tokens) return null;
    if (account === 'none') return 'com_ui_integrations_follow_both';
    if (installable) return 'com_ui_integrations_follow_install';
    return tokens ? null : 'com_ui_integrations_follow_ask';
  }
  if (account === 'none') return 'com_ui_integrations_follow_connect';
  const live = connections.filter((one) => one.status === 'active');
  const sending = live.filter(
    (one) => one.integration == null || lapsed?.has(one.integration) !== true,
  );
  if (sending.some((one) => one.kind !== 'github_token')) return 'com_ui_integrations_follow_ready';
  if (sending.length > 0) return 'com_ui_integrations_follow_triggers';
  if (live.length > 0) return 'com_ui_integrations_follow_reconnect';
  /** The sentence names an organization, so only a paused install asks for it to be resumed. */
  return canManage && connections.some((one) => one.kind !== 'github_token' && isHeld(one))
    ? 'com_ui_integrations_follow_resume'
    : 'com_ui_integrations_follow_paused';
}

/** The window's last line: whether chats can follow pull requests, or the one step left. */
export default function Follow({ state }: { state: FollowState }) {
  const localize = useLocalize();
  const text = followText(state);
  if (text == null) return null;
  const works =
    text === 'com_ui_integrations_follow_ready' || text === 'com_ui_integrations_follow_triggers';
  return (
    <p
      data-testid="integration-follow"
      className={cn(
        'border-border-light flex items-center gap-2 border-t pt-4 text-xs',
        works ? 'text-text-secondary' : 'text-text-primary',
      )}
    >
      <Bell className="size-3.5 shrink-0" aria-hidden="true" />
      {localize(text)}
    </p>
  );
}
