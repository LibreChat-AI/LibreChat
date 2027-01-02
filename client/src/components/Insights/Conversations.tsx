import { useEffect, useId, useState } from 'react';
import {
  isAgentsEndpoint,
  INSIGHTS_SEARCH_MAX_LENGTH,
  INSIGHTS_SEARCH_MIN_LENGTH,
} from 'librechat-data-provider';
import {
  SectionIcons,
  EmptyState,
  ErrorCard,
  Button,
  Skeleton,
  TableRow,
  TableBody,
  TableCell,
  TableHead,
  FilterInput,
  TableHeader,
  Table,
} from '@librechat/client';
import type { TEndpointsConfig, TInsightsParams } from 'librechat-data-provider';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { useInsightsConversationsQuery } from '~/data-provider';
import { compact, exact, modelLabel } from './format';
import { formatRecentChatDate } from './dates';
import { useLocalize } from '~/hooks';
import Truncated from './Truncated';
import Card from './Card';

const searchDelayMs = 250;
const pageSize = 10;

/** The query a typed value asks for: trimmed and capped, and none until it is long enough. */
function toQuery(input: string) {
  const trimmed = input.trim().slice(0, INSIGHTS_SEARCH_MAX_LENGTH);
  return trimmed.length >= INSIGHTS_SEARCH_MIN_LENGTH ? trimmed : '';
}

/** A row shaped like a loaded one, two lines tall, so the table keeps its height while the
 *  next page or search arrives. */
function Placeholder() {
  return (
    <TableRow aria-hidden="true">
      <TableCell size="dense" className="hidden @xl/insights:table-cell">
        <div className="flex h-9 items-center">
          <Skeleton className="h-3 w-14 rounded-sm" />
        </div>
      </TableCell>
      <TableCell size="dense">
        <div className="flex h-9 flex-col justify-center gap-2">
          <Skeleton className="h-3 w-24 rounded-sm" />
          <Skeleton className="h-3 w-36 rounded-sm" />
        </div>
      </TableCell>
      <TableCell size="dense">
        <div className="flex h-9 flex-col justify-center gap-2">
          <Skeleton className="h-3 w-3/4 rounded-sm" />
          <Skeleton className="h-3 w-24 rounded-sm" />
        </div>
      </TableCell>
      <TableCell size="dense" className="hidden @xl/insights:table-cell">
        <div className="flex h-9 items-center justify-end">
          <Skeleton className="h-3 w-6 rounded-sm" />
        </div>
      </TableCell>
      <TableCell size="dense" className="hidden @xl/insights:table-cell">
        <div className="flex h-9 items-center justify-end">
          <Skeleton className="h-3 w-8 rounded-sm" />
        </div>
      </TableCell>
    </TableRow>
  );
}

/** The period's conversations, newest first, searchable by person or chat id. Loads on its
 *  own, so paging and searching never recompute the rest of the dashboard. */
export default function Conversations({
  params,
  locale,
  endpointsConfig,
}: {
  params: TInsightsParams;
  locale: string;
  endpointsConfig?: TEndpointsConfig;
}) {
  const localize = useLocalize();
  const inputId = useId();
  const [input, setInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);

  const next = toQuery(input);
  useEffect(() => {
    if (next === search) {
      return;
    }
    const timeout = window.setTimeout(() => {
      setSearch(next);
      setPage(1);
    }, searchDelayMs);
    return () => window.clearTimeout(timeout);
  }, [next, search]);

  const query = useInsightsConversationsQuery({ ...params, search, page, pageSize });
  const rawFailure = useQueryFailure(query, JSON.stringify([params, next, page]));
  const failure = next === search ? rawFailure : null;
  const rows = query.data?.conversations ?? [];
  const pages = query.data?.pages ?? 1;
  /** Placeholders stand in for the rows from the first keystroke that asks for a different
   *  query, through the debounce and the request, until the answer to what is typed arrives;
   *  typing back to the shown query brings its rows straight back. A new page does the same,
   *  and a background refresh of the same page leaves the rows alone. */
  const loading =
    next !== search ||
    (query.isLoading && failure == null) ||
    (query.isFetching && query.isPreviousData);
  const placeholders = rows.length > 0 ? rows.length : pageSize;

  return (
    <Card
      title={localize('com_insights_latest_conversations')}
      action={
        <FilterInput
          inputId={inputId}
          label={localize('com_insights_search_placeholder')}
          maxLength={INSIGHTS_SEARCH_MAX_LENGTH}
          onChange={(event) => setInput(event.target.value)}
          onClear={() => setInput('')}
          value={input}
          containerClassName="w-full @xl/insights:w-72"
          resultCount={loading || failure != null ? undefined : rows.length}
          hasMoreResults={pages > 1}
        />
      }
      actionClassName="w-full @xl/insights:w-auto"
      footer={
        /** A page past the end, after the list shrank, keeps the pager so it can go back. */
        pages > 1 || page > 1 ? (
          <div className="text-text-secondary flex items-center justify-between gap-3">
            <span>{localize('com_insights_page_of', { page, pages })}</span>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={query.isFetching || page <= 1}
                onClick={() => setPage((value) => Math.max(1, Math.min(value - 1, pages)))}
              >
                {localize('com_ui_prev')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={query.isFetching || page >= pages}
                onClick={() => setPage((value) => value + 1)}
              >
                {localize('com_ui_next')}
              </Button>
            </div>
          </div>
        ) : undefined
      }
    >
      {loading && (
        <span className="sr-only" role="status">
          {localize('com_ui_loading')}
        </span>
      )}
      {/* A failed load or refresh says so, above any rows it kept, instead of reading as an
        empty period. */}
      {failure && (
        <ErrorCard
          inline
          className={rows.length > 0 ? 'mb-3' : undefined}
          message={localize('com_insights_conversations_error')}
          manualRetryFailed={failure.manualRetryFailed}
          action={retryAction(failure, localize('com_ui_retry'))}
        />
      )}
      {!loading && !failure && rows.length === 0 && (
        <EmptyState
          icon={SectionIcons.insights}
          title={localize(search ? 'com_insights_no_search_results' : 'com_insights_empty_period')}
        />
      )}
      {(loading || rows.length > 0) && (
        <div className="-mx-4 -mb-4 overflow-x-auto @xl/insights:-mx-5 @xl/insights:-mb-5">
          <Table unwrapped className="table-fixed @xl/insights:min-w-[48rem]">
            <TableHeader filled={false}>
              <TableRow>
                {/* A narrow card keeps who and what; the date joins the conversation's second
                  line and the counts need the room. */}
                <TableHead size="compact" className="hidden w-28 @xl/insights:table-cell">
                  {localize('com_insights_date')}
                </TableHead>
                <TableHead size="compact" className="w-2/5 @xl/insights:w-52">
                  {localize('com_insights_user')}
                </TableHead>
                <TableHead size="compact">{localize('com_insights_conversation')}</TableHead>
                <TableHead size="compact" className="hidden w-28 text-end @xl/insights:table-cell">
                  {localize('com_insights_messages')}
                </TableHead>
                <TableHead size="compact" className="hidden w-20 text-end @xl/insights:table-cell">
                  {localize('com_insights_total_tokens')}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading &&
                Array.from({ length: placeholders }, (_, index) => <Placeholder key={index} />)}
              {!loading &&
                rows.map((row) => {
                  const name = row.name.trim() || localize('com_insights_unknown_user');
                  const displayModel = row.model
                    ? modelLabel(row.model, row.endpoint, endpointsConfig)
                    : '';
                  const source =
                    row.agentName ||
                    (row.agentId
                      ? localize('com_ui_agent_unavailable')
                      : displayModel ||
                        (isAgentsEndpoint(row.endpoint)
                          ? localize('com_ui_agent_unavailable')
                          : row.endpoint));
                  return (
                    <TableRow key={`${row.conversationId}:${row.userId}`}>
                      <TableCell size="dense" className="hidden @xl/insights:table-cell">
                        <span className="text-text-secondary whitespace-nowrap">
                          {formatRecentChatDate(row.date, locale)}
                        </span>
                      </TableCell>
                      <TableCell size="dense">
                        <span className="flex min-w-0 flex-col">
                          <Truncated text={name} className="text-text-primary" />
                          {row.email && (
                            <Truncated
                              text={row.email}
                              dir="ltr"
                              className="text-text-secondary text-xs"
                            />
                          )}
                        </span>
                      </TableCell>
                      <TableCell size="dense">
                        <span className="flex min-w-0 flex-col">
                          <span dir="auto" className="text-text-primary line-clamp-1 wrap-anywhere">
                            {row.firstMessage || row.title || localize('com_insights_no_message')}
                          </span>
                          <span className="text-text-secondary truncate text-xs">
                            <span className="@xl/insights:hidden">
                              {formatRecentChatDate(row.date, locale)}
                              {source && ' · '}
                            </span>
                            {source}
                          </span>
                        </span>
                      </TableCell>
                      <TableCell size="dense" className="hidden text-end @xl/insights:table-cell">
                        {row.messages > 0 ? (
                          <span className="tabular-nums">{exact(row.messages, locale)}</span>
                        ) : (
                          <span className="text-text-secondary text-xs whitespace-nowrap">
                            {localize('com_insights_no_messages')}
                          </span>
                        )}
                      </TableCell>
                      <TableCell size="dense" className="hidden text-end @xl/insights:table-cell">
                        <span className="text-text-secondary tabular-nums">
                          {row.totalTokens > 0 ? compact(row.totalTokens, locale) : '–'}
                        </span>
                      </TableCell>
                    </TableRow>
                  );
                })}
            </TableBody>
          </Table>
        </div>
      )}
    </Card>
  );
}
