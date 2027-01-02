import { useMemo } from 'react';
import { atom, useAtom } from 'jotai';
import { parseToolName } from '@librechat/chat';
import { useQuery } from '@tanstack/react-query';
import {
  QueryKeys,
  OTHER_TOOLS,
  UNKNOWN_TOOL,
  dataService,
  toolCauses,
} from 'librechat-data-provider';
import {
  Dropdown,
  EmptyState,
  ErrorCard,
  InfoHoverCard,
  SectionIcons,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableRowHeader,
} from '@librechat/client';
import type {
  ToolCause,
  UsagePeriod,
  ToolResults,
  ToolResultsPage,
  ToolResultsParams,
} from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { useAuthContext, useLocalize } from '~/hooks';
import { getResponseStatus } from '~/utils/errors';
import { useMCPServerNames } from '~/hooks/MCP';
import { exact, percent } from '../format';
import Pager from './Pager';
import Card from '../Card';

/** A share of a handful of calls says little, so fewer show the number of calls instead. */
const FEW = 20;

const causes: Record<ToolCause, { label: TranslationKeys; help: TranslationKeys }> = {
  failed: { label: 'com_ui_failed', help: 'com_ui_tool_results_failed_help' },
  timeout: { label: 'com_ui_tool_results_timeout', help: 'com_ui_tool_results_timeout_help' },
  empty: { label: 'com_ui_tool_results_empty', help: 'com_ui_tool_results_empty_help' },
  unstarted: { label: 'com_ui_tool_results_unstarted', help: 'com_ui_tool_results_unstarted_help' },
  exit: { label: 'com_ui_tool_results_exit', help: 'com_ui_tool_results_exit_help' },
};

type Order = NonNullable<ToolResultsParams['order']>;
type Props = { period: UsagePeriod; locale: string };

export default function Tools({ period, locale }: Props) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const filters = useMemo(
    () => atom<{ order: Order; page: number }>({ order: 'count', page: 1 }),
    [],
  );
  const [{ order, page }, setFilters] = useAtom(filters);
  const params = { ...period, page, order };
  const scope = JSON.stringify([user?.tenantId, user?.id, user?.role, params]);
  const query = useQuery<ToolResultsPage, { response?: { status?: number } }>(
    [QueryKeys.toolResults, user?.tenantId, user?.id, user?.role, params],
    () => dataService.getToolResults(params),
    { enabled: !!user?.id, cacheTime: 0, retry: false, refetchOnMount: 'always' },
  );
  const failure = useQueryFailure(query, scope);
  const error = failure?.error ?? query.error;
  const status =
    (error as { response?: { status?: number } } | null)?.response?.status ??
    getResponseStatus(error);
  if (!user?.id || status === 401 || status === 403 || status === 404) return null;
  const rows = query.data?.items ?? [];
  const hasMore = query.data?.hasMore === true;
  return (
    <Card
      title={localize('com_ui_tool_results')}
      hint={
        <InfoHoverCard
          icon="info"
          label={localize('com_ui_tool_results_about')}
          content={<Help />}
        />
      }
      action={
        <Dropdown
          variant="compact"
          ariaLabel={localize('com_agents_sort_label')}
          value={order}
          options={[
            { value: 'count', label: localize('com_ui_tool_results_by_count') },
            { value: 'share', label: localize('com_ui_tool_results_by_share') },
          ]}
          onChange={(value) =>
            setFilters({ page: 1, order: value === 'share' ? 'share' : 'count' })
          }
        />
      }
      footer={
        page > 1 || hasMore ? (
          <Pager
            page={page}
            hasMore={hasMore}
            busy={query.isFetching}
            onChange={(next) => setFilters({ order, page: next })}
          />
        ) : null
      }
    >
      {failure && (
        <ErrorCard
          inline
          className={rows.length > 0 ? 'mb-3' : undefined}
          message={localize('com_ui_tool_results_error')}
          manualRetryFailed={failure.manualRetryFailed}
          action={retryAction(failure, localize('com_ui_retry'))}
        />
      )}
      {query.isLoading && !failure && <Skeleton className="h-48 rounded-lg" />}
      {query.data?.partial === true && (
        <p className="text-text-secondary mb-3 text-xs">{localize('com_ui_item_partial')}</p>
      )}
      {query.isSuccess && !failure && rows.length === 0 && (
        <EmptyState icon={SectionIcons.insights} title={localize('com_ui_tool_results_none')} />
      )}
      {rows.length > 0 && (
        <div className="-mx-4 overflow-x-auto tabular-nums">
          <Table unwrapped className="table-fixed" aria-label={localize('com_ui_tool_results')}>
            <TableHeader filled={false}>
              <TableRow interactive={false}>
                <TableHead size="compact">{localize('com_ui_export_tool')}</TableHead>
                <TableHead size="compact" className="w-32 text-end @5xl/insights:w-28">
                  {localize('com_ui_tool_results_missed')}
                </TableHead>
                {toolCauses.map((cause) => (
                  <Wide key={cause} head>
                    {localize(causes[cause].label)}
                  </Wide>
                ))}
                <Wide head>{localize('com_ui_tool_results_calls')}</Wide>
                {!period.agentIds && <Wide head>{localize('com_ui_item_users')}</Wide>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <Row key={row.name} row={row} locale={locale} />
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </Card>
  );
}

function Help() {
  const localize = useLocalize();
  return (
    <div className="flex flex-col gap-2 text-sm">
      <p>{localize('com_ui_tool_results_missed_help')}</p>
      <dl className="flex flex-col gap-2">
        {toolCauses.map((cause) => (
          <div key={cause}>
            <dt className="font-medium">{localize(causes[cause].label)}</dt>
            <dd className="text-text-secondary">{localize(causes[cause].help)}</dd>
          </div>
        ))}
      </dl>
      <p className="text-text-secondary">{localize('com_ui_tool_results_privacy')}</p>
    </div>
  );
}

/** A column that a narrow card leaves out. There the causes are listed under the tool instead. */
function Wide({ head = false, children }: { head?: boolean; children: string }) {
  const className = 'hidden w-24 text-end @5xl/insights:table-cell';
  return head ? (
    <TableHead size="compact" className={className}>
      {children}
    </TableHead>
  ) : (
    <TableCell size="dense" className={className}>
      {children}
    </TableCell>
  );
}

function Row({ row, locale }: { row: ToolResults; locale: string }) {
  const localize = useLocalize();
  const servers = useMCPServerNames();
  const { name, uses, users } = row;
  const { toolName, mcpServer, friendlyKey } = parseToolName(name, servers);
  const unknown = name === UNKNOWN_TOOL;
  let label: TranslationKeys | undefined = friendlyKey;
  if (unknown) label = 'com_ui_tool_results_unknown';
  if (name === OTHER_TOOLS) label = 'com_ui_schedule_consent_other_tools';
  const title = label ? localize(label) : toolName;
  const detail = unknown
    ? localize('com_ui_tool_results_unknown_help')
    : mcpServer || (friendlyKey && name);
  const missed = row.failed + row.timeout + row.empty + row.unstarted;
  const found = toolCauses.filter((cause) => row[cause] > 0);
  return (
    <TableRow interactive={false}>
      <TableRowHeader size="dense">
        <div className="truncate" title={title}>
          {title}
        </div>
        {detail && <div className="text-text-secondary truncate text-xs font-normal">{detail}</div>}
        {found.length > 0 && (
          <ul className="text-text-secondary flex flex-wrap gap-x-3 text-xs font-normal @5xl/insights:hidden">
            {found.map((cause) => (
              <li key={cause} className="whitespace-nowrap">
                {localize(causes[cause].label)} {exact(row[cause], locale)}
              </li>
            ))}
          </ul>
        )}
      </TableRowHeader>
      <TableCell size="dense" className="text-end">
        <div className="font-medium">{exact(missed, locale)}</div>
        <div className="text-text-secondary text-xs">
          {uses < FEW
            ? localize('com_ui_tool_results_of', { calls: exact(uses, locale) })
            : percent(missed / Math.max(uses, missed), locale, 1)}
        </div>
      </TableCell>
      {toolCauses.map((cause) => (
        <Wide key={cause}>{exact(row[cause], locale)}</Wide>
      ))}
      <Wide>{exact(uses, locale)}</Wide>
      {users != null && <Wide>{exact(users, locale)}</Wide>}
    </TableRow>
  );
}
