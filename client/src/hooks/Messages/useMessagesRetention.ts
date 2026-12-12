import { useEffect, useRef } from 'react';
import { useMatch } from 'react-router-dom';
import { QueryKeys } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import type { ActiveJobsResponse } from '~/data-provider';
import { retainMessages } from '~/data-provider/Messages/retention';
import { useGetStartupConfig } from '~/data-provider';

/** Running jobs include ones paused for an approval decision, while that decision is live. */
const hasActiveJob = (queryClient: QueryClient, conversationId: string): boolean =>
  queryClient
    .getQueryData<ActiveJobsResponse>([QueryKeys.activeJobs])
    ?.activeJobIds.includes(conversationId) === true;

/**
 * Releases left conversations' message histories from the query cache (see `retainMessages`),
 * keeping the routed conversation, and any conversation with a running job. The grace period and how many conversations keep it come from
 * `interface.historyCacheTtlMs`, `interface.historyCacheRecent` and `interface.historyCacheMaxBytes`.
 */
export default function useMessagesRetention(): void {
  const queryClient = useQueryClient();
  const { data: startupConfig } = useGetStartupConfig();
  const ttlMs = startupConfig?.interface?.historyCacheTtlMs;
  const recent = startupConfig?.interface?.historyCacheRecent;
  const maxBytes = startupConfig?.interface?.historyCacheMaxBytes;
  const routeConversationId = useMatch('/c/:conversationId')?.params.conversationId;
  const routeConversationIdRef = useRef(routeConversationId);
  routeConversationIdRef.current = routeConversationId;

  useEffect(
    () =>
      retainMessages(queryClient, {
        ttlMs,
        recent,
        maxBytes,
        isPinned: (conversationId) =>
          conversationId === routeConversationIdRef.current ||
          hasActiveJob(queryClient, conversationId),
      }),
    [queryClient, ttlMs, recent, maxBytes],
  );
}
