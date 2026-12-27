import type { QueryClient } from '@tanstack/react-query';
import { refreshScheduledChat } from '../SSE/queries';

const CHANNEL = 'librechat:schedules';

/** A browser can lack BroadcastChannel or refuse to open one; the page then tells no tab. */
function openChannel(): BroadcastChannel | undefined {
  if (typeof BroadcastChannel === 'undefined') {
    return;
  }
  try {
    return new BroadcastChannel(CHANNEL);
  } catch {
    return;
  }
}

/** After a schedule was changed or started here: asks anew for the chat open in this tab and
 *  tells the other tabs of this browser, which have no other way to learn of it. */
export function announceScheduleChange(
  queryClient: QueryClient,
  targets: Array<string | undefined>,
): void {
  refreshScheduledChat(queryClient, targets);
  const chats = targets.filter((target) => target != null);
  if (chats.length === 0) {
    return;
  }
  const channel = openChannel();
  channel?.postMessage(chats);
  channel?.close();
}

/** Asks anew when a schedule of this chat was changed or started, and says so: a run started
 *  by hand can be over before the plan is asked for, which then names nothing to wait for. */
export function watchScheduleChanges(
  queryClient: QueryClient,
  conversationId: string,
  onChange: () => void,
): () => void {
  const channel = openChannel();
  if (channel == null) {
    return () => undefined;
  }
  channel.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (!Array.isArray(data) || !data.includes(conversationId)) {
      return;
    }
    refreshScheduledChat(queryClient, data);
    onChange();
  };
  return () => channel.close();
}
