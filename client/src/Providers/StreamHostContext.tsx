import { useMemo } from 'react';
import type { StreamHost } from '@librechat/chat/react';
import {
  useActiveJobs,
  useStreamStatus,
  useAgentQueuedTurns,
  extendActiveJobsGrace,
} from '~/data-provider';
import { useParentSubagentIndex } from '~/data-provider/Subagents/parents';
import useEventServices, { useLegacyServices } from '~/hooks/SSE/services';
import { useChatTransport } from '~/Providers/ChatTransportContext';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import { useResumableServices } from '~/hooks/SSE/resumable';
import { useEventWatches } from '~/data-provider/Events';
import { useAuthContext } from '~/hooks/AuthContext';

function useTransport() {
  const { token, isAuthenticated } = useAuthContext();
  const transport = useChatTransport();
  return useMemo(
    () => (isAuthenticated && token != null ? transport.stream({ token }) : null),
    [isAuthenticated, token, transport],
  );
}

/** The app's services behind the stream bindings: the resumable stream's handlers, cache and
 *  transport, the Assistants stream, which carries its own response, and the signed-in transport
 *  other feeds attach through. */
export const appStreamHost: StreamHost = {
  useResumableServices,
  useLegacyServices,
  useTransport,
  /** Observes the receipts `useSteering` fetches, without competing for the fetch. */
  useQueuedTurnReceipts: (conversationId) => useAgentQueuedTurns(conversationId, false),
  useActiveJobs,
  extendActiveJobsGrace,
  /**
   * A conversation that follows a pull request is continued by the server when an event about
   * it arrives. Observes the list the Watching row fetches, without fetching: a watch its
   * subscription has paused continues nothing, so it expects nothing.
   */
  useExpectedRuns: (conversationId) =>
    useEventWatches(conversationId, false).data?.some((watch) => watch.paused == null) === true,
  useStreamStatus,
  useResumeSettings: (runIndex) => {
    const { config, usePaneConversation } = useChatSettings();
    return {
      configLoaded: config.loaded !== false,
      retentionMode: config.retentionMode,
      conversation: usePaneConversation(runIndex),
    };
  },
  useParentSubagentIndex,
  useEventServices,
};

export { StreamHostProvider, useStreamHost } from '@librechat/chat/react';
