import { useMemo, useState } from 'react';
import {
  Label,
  Input,
  Button,
  Spinner,
  OGDialog,
  DataTable,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogTrigger,
  OGDialogContent,
} from '@librechat/client';
import { useAdminUsageSummaryQuery, useGetStartupConfig } from '~/data-provider';
import { formatCost } from '~/utils/tokens';
import { useLocalize } from '~/hooks';

const USAGE_SUMMARY_LIMIT = 100;

export default function UsagePanel() {
  const localize = useLocalize();
  const [isOpen, setIsOpen] = useState(false);
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [offset, setOffset] = useState(0);

  const { data: startupConfig } = useGetStartupConfig();
  const { data, isLoading, isError, refetch } = useAdminUsageSummaryQuery(
    {
      startDate: startDate || undefined,
      endDate: endDate || undefined,
      offset,
      limit: USAGE_SUMMARY_LIMIT,
    },
    { enabled: isOpen },
  );

  const columns = useMemo(
    () => [
      {
        accessorKey: 'name',
        header: () => localize('com_ui_name'),
        cell: ({ row }) => (
          <div className="flex flex-col gap-0.5">
            <span className="truncate text-sm">
              {row.original.name || row.original.email || row.original.user}
            </span>
            {row.original.name && row.original.email && (
              <span className="text-text-secondary truncate text-xs">{row.original.email}</span>
            )}
          </div>
        ),
        meta: { size: '45%', mobileSize: '55%' },
      },
      {
        accessorKey: 'totalCost',
        header: () => localize('com_ui_admin_usage_cost'),
        cell: ({ row }) =>
          formatCost(row.original.totalCost / 1_000_000, startupConfig?.interface?.currency),
        meta: { size: '30%', mobileSize: '25%' },
      },
      {
        accessorKey: 'transactionCount',
        header: () => localize('com_ui_admin_usage_transactions'),
        meta: { size: '25%', mobileSize: '20%' },
      },
    ],
    [localize, startupConfig?.interface?.currency],
  );

  return (
    <OGDialog open={isOpen} onOpenChange={setIsOpen}>
      <OGDialogTrigger asChild onClick={() => setIsOpen(true)}>
        <Button variant="outline">{localize('com_ui_admin_usage')}</Button>
      </OGDialogTrigger>
      <OGDialogContent title={localize('com_ui_admin_usage')} className="w-11/12 max-w-4xl">
        <OGDialogHeader>
          <OGDialogTitle>{localize('com_ui_admin_usage')}</OGDialogTitle>
        </OGDialogHeader>
        <div className="flex flex-wrap items-end gap-3 pb-3">
          <div className="flex flex-col gap-1">
            <Label htmlFor="usage-start-date" variant="secondary">
              {localize('com_ui_admin_usage_start_date')}
            </Label>
            <Input
              id="usage-start-date"
              type="date"
              value={startDate}
              onChange={(e) => {
                setStartDate(e.target.value);
                setOffset(0);
              }}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="usage-end-date" variant="secondary">
              {localize('com_ui_admin_usage_end_date')}
            </Label>
            <Input
              id="usage-end-date"
              type="date"
              value={endDate}
              onChange={(e) => {
                setEndDate(e.target.value);
                setOffset(0);
              }}
            />
          </div>
        </div>
        {isLoading && <Spinner className="mx-auto h-6 w-6" />}
        {isError && (
          <div role="alert">
            {localize('com_ui_error')}{' '}
            <Button onClick={() => refetch()}>{localize('com_ui_retry')}</Button>
          </div>
        )}
        {!isError && !isLoading && (data?.items.length ?? 0) === 0 && (
          <p className="text-text-secondary py-6 text-center text-sm">
            {localize('com_ui_admin_usage_empty')}
          </p>
        )}
        {!isLoading && (data?.items.length ?? 0) > 0 && (
          <DataTable
            columns={columns}
            data={data?.items ?? []}
            className="scrollbar-gutter-stable"
            showCheckboxes={false}
            hasNextPage={false}
            isFetchingNextPage={false}
            fetchNextPage={() => Promise.resolve()}
            isLoading={isLoading}
            enableSearch={false}
          />
        )}
        {data && data.total > USAGE_SUMMARY_LIMIT && (
          <div className="flex justify-end gap-2">
            <Button
              disabled={offset === 0}
              onClick={() => setOffset(Math.max(0, offset - USAGE_SUMMARY_LIMIT))}
            >
              {localize('com_ui_back')}
            </Button>
            <Button
              disabled={offset + USAGE_SUMMARY_LIMIT >= data.total}
              onClick={() => setOffset(offset + USAGE_SUMMARY_LIMIT)}
            >
              {localize('com_ui_next')}
            </Button>
          </div>
        )}
      </OGDialogContent>
    </OGDialog>
  );
}
