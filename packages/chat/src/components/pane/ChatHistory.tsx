import { useMemo, useState } from 'react';
import { QueryKeys } from 'librechat-data-provider';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Button, ErrorCard, useLocalize } from '@librechat/client';
import type { ReactElement, ReactNode } from 'react';
import type { ChatBackend } from '../../core/transport/backend';
import { useRetryLoad } from '../../react/retry';
import { backendId } from './backend';

export type ChatHistoryProps = {
  backend: Pick<ChatBackend, 'listConversations'>;
  /** Non-secret session identifier. Change it with account or tenant changes, not token refreshes. */
  sessionKey: string;
  conversationId?: string;
  disabled?: boolean;
  onSelect: (conversationId: string) => void;
  /** Rows after the last chat. */
  children?: ReactNode;
};

/** Authenticated conversation picker for use inside ChatRoot. Navigation stays with the host. */
export function ChatHistory(props: ChatHistoryProps): ReactElement {
  return <History key={JSON.stringify([backendId(props.backend), props.sessionKey])} {...props} />;
}

function History({
  backend,
  sessionKey,
  conversationId,
  disabled,
  onSelect,
  children,
}: ChatHistoryProps): ReactElement {
  const localize = useLocalize();
  const history = useInfiniteQuery({
    queryKey: [QueryKeys.allConversations, backendId(backend), sessionKey],
    cacheTime: 0,
    queryFn: ({ pageParam, signal }) =>
      backend.listConversations(typeof pageParam === 'string' ? pageParam : undefined, signal),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const [failed, setFailed] = useState<{ backend: typeof backend; error: typeof history.error }>();
  const pageFailed =
    history.isError && failed?.backend === backend && failed.error === history.error;

  async function next() {
    const result = await history.fetchNextPage({ cancelRefetch: false });
    setFailed(result.isError ? { backend, error: result.error } : undefined);
    return result;
  }

  const scope = `${backendId(backend) ?? ''}:${sessionKey}`;
  const failure = useRetryLoad({
    isError: history.isError,
    error: history.error,
    isFetching: history.isFetching,
    scope,
    retry: pageFailed ? next : () => history.refetch({ cancelRefetch: false }),
  });

  const rows = useMemo(() => {
    const rows = new Map<string, string | null | undefined>();
    for (const page of history.data?.pages ?? []) {
      for (const row of page.conversations) {
        if (row.conversationId && !rows.has(row.conversationId)) {
          rows.set(row.conversationId, row.title);
        }
      }
    }
    return Array.from(rows);
  }, [history.data]);
  return (
    <section className="text-text-primary" aria-label={localize('com_ui_chats')}>
      {rows.length > 0 && (
        <ul>
          {rows.map(([id, title]) => (
            <li key={id}>
              <Button
                type="button"
                variant="ghost"
                aria-current={id === conversationId ? true : undefined}
                disabled={disabled}
                onClick={() => onSelect(id)}
              >
                {title || localize('com_ui_untitled')}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {history.isFetching && !failure.visible && <p role="status">{localize('com_ui_loading')}</p>}
      {history.isSuccess && !history.isFetching && rows.length === 0 && (
        <p>{localize('com_ui_workspace_no_chats')}</p>
      )}
      {failure.visible && (
        <ErrorCard
          className="my-2"
          message={localize('com_ui_chats_load_error')}
          manualRetryFailed={failure.manualRetryFailed}
          action={failure.action(localize('com_ui_retry'))}
        />
      )}
      {history.hasNextPage && !failure.visible && (
        <Button type="button" disabled={history.isFetching} onClick={() => void next()}>
          {localize('com_ui_load_more')}
        </Button>
      )}
      {children}
    </section>
  );
}
