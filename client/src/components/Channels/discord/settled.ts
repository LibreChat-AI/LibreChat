import type { TranslationKeys } from '~/hooks';

const CHANNEL = 'librechat-discord-install';

/** How a server connection ended, told by the return page to the tab that opened Discord. */
export type InstallOutcome = {
  applicationId: string;
  /** The flow that ended, when the server named it. */
  flowId?: string;
  /** Why it did not connect; absent after a connection. */
  failure?: TranslationKeys;
};

export function announceInstall(outcome: InstallOutcome): void {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage(outcome);
  channel.close();
}

export function onInstallOutcome(listener: (outcome: InstallOutcome) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (event: MessageEvent<InstallOutcome>) => listener(event.data);
  return () => channel.close();
}
