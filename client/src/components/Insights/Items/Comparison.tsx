import { useMemo, useRef } from 'react';
import { atom, useAtom } from 'jotai';
import { useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { QueryKeys, dataService, usageKinds } from 'librechat-data-provider';
import {
  SectionIcons,
  EmptyState,
  Alert,
  Button,
  Dropdown,
  OGDialog,
  OGDialogTemplate,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@librechat/client';
import type { UsagePage, UsageItem, UsagePeriod, UsageKind } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useAuthContext, useLocalize } from '~/hooks';
import { formatRecentChatDate } from '../dates';
import { exact } from '../format';
import Card from '../Card';
import Item from './Item';

const typeNames: Record<UsageKind, TranslationKeys> = {
  skill: 'com_marketplace_kind_skill',
  prompt: 'com_marketplace_kind_prompt',
  mcp: 'com_marketplace_kind_mcp',
  agent: 'com_marketplace_kind_agent',
};

type Props = { period: UsagePeriod; locale: string };

export default function Comparison({ period, locale }: Props) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const filters = useMemo(
    () =>
      atom<{ kind?: UsageKind; order: 'asc' | 'desc'; page: number }>({ order: 'desc', page: 1 }),
    [],
  );
  const report = useMemo(() => atom<UsageItem | undefined>(undefined), []);
  const [{ kind, order, page }, setFilters] = useAtom(filters);
  const [selected, setSelected] = useAtom(report);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const params = { ...period, kind, page, order };
  const query = useQuery<UsagePage, { response?: { status?: number } }>(
    [QueryKeys.usageComparison, user?.tenantId, user?.id, user?.role, params],
    () => dataService.getUsageComparison(params),
    { enabled: !!user?.id, cacheTime: 0, retry: false, refetchOnMount: 'always' },
  );
  const status = query.error?.response?.status;
  if (!user?.id || status === 401 || status === 403 || status === 404) return null;
  const rows = query.data?.items ?? [];
  const Sort = order === 'desc' ? ArrowDown : ArrowUp;
  const hasMore = query.data?.hasMore === true;
  return (
    <Card
      title={localize('com_ui_usage_compare')}
      action={
        <Dropdown
          variant="compact"
          ariaLabel={localize('com_ui_usage_type')}
          value={kind ?? 'all'}
          options={[
            { value: 'all', label: localize('com_ui_all_proper') },
            ...usageKinds.map((value) => ({ value, label: localize(typeNames[value]) })),
          ]}
          onChange={(value) => {
            setFilters({ page: 1, order, kind: usageKinds.find((k) => k === value) });
          }}
        />
      }
      footer={
        page > 1 || hasMore ? (
          <div className="flex items-center justify-between gap-2">
            <span>{localize('com_ui_usage_page', { page })}</span>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={query.isFetching || page <= 1}
                onClick={() => setFilters({ kind, order, page: page - 1 })}
              >
                {localize('com_ui_prev')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={query.isFetching || !hasMore}
                onClick={() => setFilters({ kind, order, page: page + 1 })}
              >
                {localize('com_ui_next')}
              </Button>
            </div>
          </div>
        ) : null
      }
    >
      {query.isError && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Alert>{localize('com_ui_item_error')}</Alert>
          <Button size="sm" variant="outline" onClick={() => void query.refetch()}>
            {localize('com_agents_error_retry')}
          </Button>
        </div>
      )}
      {query.isLoading && <Skeleton className="h-48 rounded-lg" />}
      {query.isSuccess && rows.length === 0 && (
        <EmptyState icon={SectionIcons.insights} title={localize('com_ui_item_empty')} />
      )}
      {query.isSuccess && rows.length > 0 && (
        <div className="-mx-4 -mb-4 overflow-x-auto @xl/insights:-mx-5 @xl/insights:-mb-5">
          <Table unwrapped className="table-fixed">
            <TableHeader filled={false}>
              <TableRow>
                <TableHead size="compact">{localize('com_ch_item')}</TableHead>
                <TableHead size="compact" className="hidden w-32 @xl/insights:table-cell">
                  {localize('com_ui_usage_type')}
                </TableHead>
                <TableHead
                  size="compact"
                  aria-sort={order === 'desc' ? 'descending' : 'ascending'}
                  className="w-24 text-end"
                >
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setFilters({ page: 1, kind, order: order === 'desc' ? 'asc' : 'desc' });
                    }}
                  >
                    {localize('com_ui_item_uses')}
                    <Sort className="size-3.5" aria-hidden />
                  </Button>
                </TableHead>
                <TableHead size="compact" className="w-20 text-end">
                  {localize('com_ui_item_users')}
                </TableHead>
                <TableHead size="compact" className="hidden w-40 text-end @xl/insights:table-cell">
                  {localize('com_ui_item_last')}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow
                  key={row.kind + ':' + row.itemId}
                  className="cursor-pointer"
                  onClick={(event) => {
                    trigger.current = event.currentTarget.querySelector('button');
                    setSelected(row);
                  }}
                >
                  <TableCell size="dense">
                    <Button variant="ghost" size="sm" className="max-w-full justify-start">
                      <span className="truncate">{row.name}</span>
                    </Button>
                    <div className="text-text-secondary truncate px-2 text-xs @xl/insights:hidden">
                      {localize(typeNames[row.kind])}
                    </div>
                  </TableCell>
                  <TableCell size="dense" className="hidden @xl/insights:table-cell">
                    {localize(typeNames[row.kind])}
                  </TableCell>
                  <TableCell size="dense" className="text-end">
                    <span className="tabular-nums">{exact(row.uses, locale)}</span>
                  </TableCell>
                  <TableCell size="dense" className="text-end">
                    <span className="tabular-nums">{exact(row.users, locale)}</span>
                  </TableCell>
                  <TableCell size="dense" className="hidden text-end @xl/insights:table-cell">
                    {row.lastUsed && formatRecentChatDate(row.lastUsed, locale)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {selected && (
        <OGDialog
          open
          triggerRef={trigger}
          onOpenChange={(open) => {
            if (!open) setSelected(undefined);
          }}
        >
          <OGDialogTemplate
            title={selected.name}
            onOpenAutoFocus={(event) => {
              // Focusing the first control would open the definitions over the report.
              if (event.target instanceof HTMLElement) {
                event.preventDefault();
                event.target.focus();
              }
            }}
            showCloseButton
            showCancelButton={false}
            main={<Item kind={selected.kind} itemId={selected.itemId} initialPeriod={period} />}
          />
        </OGDialog>
      )}
    </Card>
  );
}
