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

/** A browser can lack BroadcastChannel or refuse to open one; the page then tells no tab. */
function openChannel(): BroadcastChannel | undefined {
  if (typeof BroadcastChannel === 'undefined') return;
  try {
    return new BroadcastChannel(CHANNEL);
  } catch {
    return;
  }
}

export function announceInstall(outcome: InstallOutcome): void {
  const channel = openChannel();
  if (!channel) return;
  channel.postMessage(outcome);
  channel.close();
}

export function onInstallOutcome(listener: (outcome: InstallOutcome) => void): () => void {
  const channel = openChannel();
  if (!channel) return () => {};
  channel.onmessage = (event: MessageEvent<InstallOutcome>) => listener(event.data);
  return () => channel.close();
}
