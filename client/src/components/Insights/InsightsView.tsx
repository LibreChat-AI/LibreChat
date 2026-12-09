import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Check, Minus } from 'lucide-react';
import { Navigate, useSearchParams } from 'react-router-dom';
import {
  Button,
  FilterInput,
  InfoHoverCard,
  MultiSelect,
  Radio,
  Spinner,
  TooltipAnchor,
} from '@librechat/client';
import {
  INSIGHTS_MAX_RANGE_DAYS,
  INSIGHTS_SEARCH_MAX_LENGTH,
  INSIGHTS_SEARCH_MIN_LENGTH,
} from 'librechat-data-provider';
import type {
  InsightsRange,
  TInsightsChurnedUser,
  TInsightsConversation,
  TInsightsParams,
  TInsightsUser,
} from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import {
  useInsightsQuery,
  useGetStartupConfig,
  useInsightsAccessQuery,
  useInsightsConversationsQuery,
} from '~/data-provider';
import { formatDateWithFormatter, formatRecentChatDate, parseValidDate } from './dates';
import { clearAgentFilters, shouldRecoverAgentFilters } from './agentFilters';
import { useAuthContext, useDocumentTitle, useLocalize } from '~/hooks';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { LocalizedDateRangePicker } from '~/components/ui';
import { getRollingDateRange } from './dateRange';
import { insightsAvailable } from './available';
import { cn } from '~/utils';

type ShortcutRange = Exclude<InsightsRange, 'custom'>;
type Localize = ReturnType<typeof useLocalize>;
type SparklinePoint = { date: string; value: number };
type CustomDateRange = { startDate: Date; endDate: Date };

type KpiCardData = {
  id: 'conversations' | 'users' | 'messages' | 'tokens';
  title: string;
  description?: string;
  value: number;
  sparkline: SparklinePoint[];
};

const ranges: Array<{ value: ShortcutRange; labelKey: TranslationKeys; days: number }> = [
  { value: '24h', labelKey: 'com_insights_range_24_hours', days: 1 },
  { value: '7d', labelKey: 'com_insights_range_7_days', days: 7 },
  { value: '30d', labelKey: 'com_insights_range_30_days', days: 30 },
];
const dateRangeSelectionDelayMs = 350;
const searchDelayMs = 350;

function formatValue(value: number, locale: string) {
  return new Intl.NumberFormat(locale, {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(value);
}

function formatExactValue(value: number, locale: string) {
  return new Intl.NumberFormat(locale).format(value);
}

function displayUserName(name: string | null | undefined, localize: Localize) {
  return (typeof name === 'string' ? name.trim() : '') || localize('com_insights_unknown_user');
}

const isOverflowing = (event: React.MouseEvent<HTMLElement>) => {
  const target = event.currentTarget;
  return target.scrollWidth > target.clientWidth || target.scrollHeight > target.clientHeight;
};

function TruncatedText({
  text,
  className,
  dir,
}: {
  text: string;
  className?: string;
  dir?: 'ltr' | 'rtl' | 'auto';
}) {
  if (!text) {
    return null;
  }
  return (
    <TooltipAnchor
      description={text}
      showOnHover={isOverflowing}
      className="cursor-default"
      render={<span dir={dir} className={cn('block', className)} />}
    >
      {text}
    </TooltipAnchor>
  );
}

function responseStatus(error: unknown) {
  return (error as { response?: { status?: number } } | undefined)?.response?.status;
}

function getShortcutDateRange(range: ShortcutRange) {
  const days = ranges.find((item) => item.value === range)?.days ?? 7;
  return getRollingDateRange(new Date(), days);
}

function Panel({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <section
      className={cn(
        /** Click UI gives dashboard widgets their own surface and stroke, a step lighter
         *  than the page in dark mode; in light they match the page surface and light rule. */
        'border-chart-widget-stroke bg-chart-widget-surface min-w-0 rounded-lg border p-5',
        className,
      )}
    >
      {children}
    </section>
  );
}

function EmptyState({ message }: { message: string }) {
  return (
    <div className="text-text-secondary flex min-h-40 items-center justify-center text-sm">
      {message}
    </div>
  );
}

function LoadingState({ message }: { message: string }) {
  return (
    <Panel className="flex min-h-52 flex-col items-center justify-center gap-3">
      <Spinner tone="secondary" className="size-7" />
      <span className="text-text-secondary text-sm">{message}</span>
    </Panel>
  );
}

function Sparkline({
  values,
  label,
  locale,
}: {
  values: SparklinePoint[];
  label: string;
  locale: string;
}) {
  const patternId = useId().replace(/:/g, '');
  const tooltipId = useId();
  const [activeIndex, setActiveIndex] = useState<number>();
  const [bounds, setBounds] = useState<{ width: number; height: number } | null>(null);
  const chartRef = useRef<HTMLDivElement | null>(null);
  const boundsRef = useRef<{ left: number; width: number; height: number } | null>(null);
  const frameRef = useRef<number | null>(null);
  const pointerXRef = useRef<number>(0);

  const { points, line, area } = useMemo(() => {
    if (values.length < 2) {
      return { points: [], line: '', area: '' };
    }
    const maximum = Math.max(1, ...values.map((point) => point.value));
    const computed = values.map((point, index) => ({
      ...point,
      x: (index / (values.length - 1)) * 300,
      y: 52 - (point.value / maximum) * 46,
    }));
    return {
      points: computed,
      line: computed.map((point) => `${point.x},${point.y}`).join(' '),
      area: `M 0 56 L ${computed.map((point) => `${point.x} ${point.y}`).join(' L ')} L 300 56 Z`,
    };
  }, [values]);

  const formatter = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'UTC',
      }),
    [locale],
  );
  /** The 24 hour range buckets by hour, so its points name the hour as well. */
  const hourFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        timeZone: 'UTC',
      }),
    [locale],
  );

  useEffect(
    () => () => {
      if (frameRef.current != null) {
        window.cancelAnimationFrame(frameRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (activeIndex == null || typeof ResizeObserver === 'undefined') {
      return;
    }
    const node = chartRef.current;
    if (!node) {
      return;
    }
    const observer = new ResizeObserver(() => {
      const rect = node.getBoundingClientRect();
      const measured = { left: rect.left, width: rect.width, height: rect.height };
      boundsRef.current = measured;
      setBounds((current) =>
        current && current.width === measured.width && current.height === measured.height
          ? current
          : { width: measured.width, height: measured.height },
      );
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [activeIndex]);

  if (points.length < 2) {
    return <div className="mt-2 h-14" />;
  }

  const measureBounds = (element: HTMLDivElement) => {
    const rect = element.getBoundingClientRect();
    const measured = { left: rect.left, width: rect.width, height: rect.height };
    boundsRef.current = measured;
    setBounds((current) =>
      current && current.width === measured.width && current.height === measured.height
        ? current
        : { width: measured.width, height: measured.height },
    );
    return measured;
  };

  const clearPendingFrame = () => {
    if (frameRef.current != null) {
      window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
  };

  const handleMouseMove = (event: React.MouseEvent<HTMLDivElement>) => {
    pointerXRef.current = event.clientX;
    if (frameRef.current != null) {
      return;
    }
    const element = event.currentTarget;
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null;
      const currentBounds =
        boundsRef.current && boundsRef.current.width > 0
          ? boundsRef.current
          : measureBounds(element);
      if (currentBounds.width <= 0) {
        return;
      }
      const ratio = Math.max(
        0,
        Math.min(1, (pointerXRef.current - currentBounds.left) / currentBounds.width),
      );
      const nextIndex = Math.round(ratio * (points.length - 1));
      setActiveIndex((current) => (current === nextIndex ? current : nextIndex));
    });
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      setActiveIndex(undefined);
      return;
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setActiveIndex((current) => Math.max(0, (current ?? points.length - 1) - 1));
      return;
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      setActiveIndex((current) => Math.min(points.length - 1, (current ?? 0) + 1));
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      setActiveIndex(points.length - 1);
    }
  };

  const clampedIndex =
    activeIndex == null ? undefined : Math.max(0, Math.min(activeIndex, points.length - 1));
  const activePoint = clampedIndex == null ? undefined : points[clampedIndex];
  const xRatio = activePoint ? activePoint.x / 300 : 0;
  const yRatio = activePoint ? activePoint.y / 56 : 0;
  const tooltipRatio = Math.max(0.14, Math.min(0.86, xRatio));
  const usePixelTransforms = bounds != null && bounds.width > 0 && bounds.height > 0;
  const formattedActiveDate = activePoint
    ? formatDateWithFormatter(
        activePoint.date,
        activePoint.date.includes('T') ? hourFormatter : formatter,
      )
    : '';

  return (
    <div
      ref={chartRef}
      dir="ltr"
      className="text-status-info focus-visible:ring-text-primary relative mt-2 h-14 w-full rounded outline-hidden focus-visible:ring-2 focus-visible:ring-offset-2"
      role="img"
      tabIndex={0}
      aria-label={label}
      aria-describedby={activePoint ? tooltipId : undefined}
      onFocus={(event) => {
        measureBounds(event.currentTarget);
        setActiveIndex(points.length - 1);
      }}
      onBlur={() => {
        clearPendingFrame();
        boundsRef.current = null;
        setActiveIndex(undefined);
      }}
      onMouseEnter={(event) => {
        measureBounds(event.currentTarget);
      }}
      onMouseLeave={() => {
        clearPendingFrame();
        boundsRef.current = null;
        setActiveIndex(undefined);
      }}
      onMouseMove={handleMouseMove}
      onKeyDown={handleKeyDown}
    >
      <svg
        className="h-full w-full overflow-visible"
        viewBox="0 0 300 56"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <defs>
          <pattern id={patternId} width="6" height="6" patternUnits="userSpaceOnUse">
            <path
              d="M-1 1 L1 -1 M0 6 L6 0 M5 7 L7 5"
              stroke="currentColor"
              strokeWidth="0.8"
              opacity="0.22"
            />
          </pattern>
        </defs>
        <path d={area} fill={`url(#${patternId})`} />
        <polyline
          points={line}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      {activePoint && (
        <>
          <span
            aria-hidden="true"
            className="bg-border-medium pointer-events-none absolute top-0 left-0 h-full w-px"
            style={
              usePixelTransforms
                ? { transform: `translate3d(${xRatio * bounds.width}px, 0, 0)` }
                : { left: `${xRatio * 100}%` }
            }
          />
          <span
            aria-hidden="true"
            className="bg-status-info ring-surface-primary pointer-events-none absolute top-0 left-0 size-2 rounded-full ring-2"
            style={
              usePixelTransforms
                ? {
                    transform: `translate3d(${xRatio * bounds.width}px, ${yRatio * bounds.height}px, 0) translate(-50%, -50%)`,
                  }
                : {
                    left: `${xRatio * 100}%`,
                    top: `${yRatio * 100}%`,
                    transform: 'translate(-50%, -50%)',
                  }
            }
          />
          <span
            id={tooltipId}
            role="tooltip"
            className="border-border-light bg-surface-primary text-text-primary pointer-events-none absolute bottom-full left-0 mb-2 rounded-lg border px-2.5 py-1.5 text-xs whitespace-nowrap shadow-lg"
            style={
              usePixelTransforms
                ? {
                    transform: `translate3d(${tooltipRatio * bounds.width}px, 0, 0) translateX(-50%)`,
                  }
                : {
                    left: `${tooltipRatio * 100}%`,
                    transform: 'translateX(-50%)',
                  }
            }
          >
            {formattedActiveDate} <strong>{formatExactValue(activePoint.value, locale)}</strong>
          </span>
        </>
      )}
    </div>
  );
}

function KpiCard({ card, locale }: { card: KpiCardData; locale: string }) {
  const localize = useLocalize();
  return (
    <Panel>
      <h2 className="text-text-muted inline-flex items-center gap-1.5 text-sm font-normal">
        {card.title}
        {card.description && <InfoHoverCard text={card.description} />}
      </h2>
      <div className="text-text-primary mt-3 text-4xl leading-none font-semibold tabular-nums">
        {formatValue(card.value, locale)}
      </div>
      <Sparkline
        values={card.sparkline}
        label={localize('com_insights_sparkline_accessibility', { label: card.title })}
        locale={locale}
      />
    </Panel>
  );
}

function TablePanel({ title, children }: { title: React.ReactNode; children: React.ReactNode }) {
  return (
    <Panel className="overflow-hidden">
      <h2 className="text-text-primary mb-3 text-base font-semibold">{title}</h2>
      {children}
    </Panel>
  );
}

function UserCell({ name, email, localize }: { name: string; email: string; localize: Localize }) {
  return (
    <div className="flex min-w-0 flex-col items-start">
      <TruncatedText
        text={displayUserName(name, localize)}
        dir="auto"
        className="text-text-primary max-w-full truncate"
      />
      {email && (
        <TruncatedText
          text={email}
          dir="ltr"
          className="text-text-secondary max-w-full truncate text-xs"
        />
      )}
    </div>
  );
}

function TopUsersTable({
  rows,
  localize,
  locale,
}: {
  rows: TInsightsUser[];
  localize: Localize;
  locale: string;
}) {
  return (
    <TablePanel title={localize('com_insights_top_users')}>
      {rows.length === 0 ? (
        <EmptyState message={localize('com_insights_no_data')} />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[26.25rem] table-fixed text-start text-sm">
            <thead className="border-border-medium text-text-secondary border-b text-xs">
              <tr>
                <th scope="col" className="px-2 py-2 text-start font-medium">
                  {localize('com_insights_user')}
                </th>
                <th
                  scope="col"
                  className="w-[6.5rem] px-2 py-2 text-end font-medium whitespace-nowrap"
                >
                  {localize('com_insights_messages')}
                </th>
                <th
                  scope="col"
                  className="w-[5.5rem] px-2 py-2 text-end font-medium whitespace-nowrap"
                >
                  {localize('com_insights_chats')}
                </th>
              </tr>
            </thead>
            <tbody className="divide-border-light divide-y">
              {rows.map((entry) => (
                <tr key={entry.userId} className="hover:bg-surface-hover">
                  <td className="overflow-hidden px-2 py-3">
                    <UserCell {...entry} localize={localize} />
                  </td>
                  <td className="px-2 py-3 text-end whitespace-nowrap tabular-nums">
                    {formatExactValue(entry.messages, locale)}
                  </td>
                  <td className="px-2 py-3 text-end whitespace-nowrap tabular-nums">
                    {formatExactValue(entry.conversations, locale)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </TablePanel>
  );
}

function ChurnedUsersTable({
  rows,
  localize,
  locale,
}: {
  rows: TInsightsChurnedUser[];
  localize: Localize;
  locale: string;
}) {
  const definition = localize('com_insights_churned_users_definition');
  const dateFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      }),
    [locale],
  );
  return (
    <TablePanel
      title={
        <span className="inline-flex items-center gap-1.5">
          {localize('com_insights_churned_users')}
          <InfoHoverCard text={definition} />
        </span>
      }
    >
      {rows.length === 0 ? (
        <EmptyState message={localize('com_insights_no_data')} />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[35rem] table-fixed text-start text-sm">
            <thead className="border-border-medium text-text-secondary border-b text-xs">
              <tr>
                <th scope="col" className="px-2 py-2 text-start font-medium">
                  {localize('com_insights_user')}
                </th>
                <th
                  scope="col"
                  className="w-[5.75rem] px-2 py-2 text-end font-medium whitespace-nowrap"
                >
                  {localize('com_insights_messages')}
                </th>
                <th
                  scope="col"
                  className="w-[4.75rem] px-2 py-2 text-end font-medium whitespace-nowrap"
                >
                  {localize('com_insights_chats')}
                </th>
                <th
                  scope="col"
                  className="w-[6.5rem] px-2 py-2 text-end font-medium whitespace-nowrap"
                >
                  {localize('com_insights_first_seen')}
                </th>
                <th
                  scope="col"
                  className="w-[6.5rem] px-2 py-2 text-end font-medium whitespace-nowrap"
                >
                  {localize('com_insights_last_seen')}
                </th>
              </tr>
            </thead>
            <tbody className="divide-border-light divide-y">
              {rows.map((entry) => (
                <tr key={entry.userId} className="hover:bg-surface-hover">
                  <td className="overflow-hidden px-2 py-3">
                    <UserCell {...entry} localize={localize} />
                  </td>
                  <td className="px-2 py-3 text-end whitespace-nowrap tabular-nums">
                    {formatExactValue(entry.messages, locale)}
                  </td>
                  <td className="px-2 py-3 text-end whitespace-nowrap tabular-nums">
                    {formatExactValue(entry.conversations, locale)}
                  </td>
                  <td className="text-text-secondary px-2 py-3 text-end whitespace-nowrap">
                    {formatDateWithFormatter(entry.firstSeen, dateFormatter)}
                  </td>
                  <td className="text-text-secondary px-2 py-3 text-end whitespace-nowrap">
                    {formatDateWithFormatter(entry.lastSeen, dateFormatter)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </TablePanel>
  );
}

function LatestConversations({
  rows,
  search,
  activeSearch,
  page,
  pages,
  isFetching,
  setPage,
  setSearch,
  localize,
  locale,
}: {
  rows: TInsightsConversation[];
  search: string;
  activeSearch: string;
  page: number;
  pages: number;
  isFetching: boolean;
  setPage: React.Dispatch<React.SetStateAction<number>>;
  setSearch: React.Dispatch<React.SetStateAction<string>>;
  localize: Localize;
  locale: string;
}) {
  const searchInputId = useId();
  const normalizedPages = Number.isFinite(pages) && pages > 0 ? Math.floor(pages) : 0;
  const normalizedPage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
  const totalPages = Math.max(1, normalizedPages);
  const showPagination = rows.length > 0 || normalizedPage > 1 || normalizedPages > 1;

  return (
    <Panel className="overflow-hidden">
      <div className="mb-3 flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <h2 className="text-base font-semibold">
            {localize('com_insights_latest_conversations')}
          </h2>
          {isFetching && <Spinner tone="secondary" className="size-4" />}
        </div>
        <FilterInput
          inputId={searchInputId}
          label={localize('com_insights_search_placeholder')}
          maxLength={INSIGHTS_SEARCH_MAX_LENGTH}
          onChange={(event) => setSearch(event.target.value)}
          onClear={() => setSearch('')}
          value={search}
          containerClassName="w-full sm:max-w-md"
        />
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[56.25rem] table-fixed text-start text-sm">
          <thead className="border-border-medium text-text-secondary border-b text-xs">
            <tr>
              <th
                scope="col"
                className="w-[7.5rem] px-2 py-2 text-start font-medium whitespace-nowrap"
              >
                {localize('com_insights_date')}
              </th>
              <th scope="col" className="w-[12rem] px-2 py-2 text-start font-medium">
                {localize('com_insights_user')}
              </th>
              <th scope="col" className="w-[10rem] px-2 py-2 text-start font-medium">
                {localize('com_insights_agent')}
              </th>
              <th scope="col" className="px-2 py-2 text-start font-medium">
                {localize('com_insights_first_message')}
              </th>
              <th
                scope="col"
                className="w-[6.5rem] px-2 py-2 text-end font-medium whitespace-nowrap"
              >
                {localize('com_insights_messages')}
              </th>
              <th scope="col" className="w-24 px-2 py-2 text-end font-medium whitespace-nowrap">
                {localize('com_insights_total_tokens')}
              </th>
            </tr>
          </thead>
          <tbody className="divide-border-light divide-y">
            {rows.map((conversation) => (
              <tr
                key={`${conversation.conversationId}:${conversation.userId}`}
                className="hover:bg-surface-hover"
              >
                <td className="text-text-secondary px-2 py-3 whitespace-nowrap">
                  {formatRecentChatDate(conversation.date, locale)}
                </td>
                <td className="overflow-hidden px-2 py-3">
                  <UserCell {...conversation} localize={localize} />
                </td>
                <td className="overflow-hidden px-2 py-3">
                  <div className="flex min-w-0 items-start">
                    <TruncatedText
                      text={conversation.agentName}
                      dir="auto"
                      className="text-text-secondary max-w-full truncate"
                    />
                  </div>
                </td>
                <td className="max-w-xl px-2 py-3">
                  <div className="flex min-w-0 items-start">
                    <TruncatedText
                      text={conversation.firstMessage || localize('com_insights_no_message')}
                      dir="auto"
                      className="line-clamp-2 max-w-full wrap-anywhere"
                    />
                  </div>
                </td>
                <td className="px-2 py-3 text-end whitespace-nowrap tabular-nums">
                  {formatExactValue(conversation.messages, locale)}
                </td>
                <td className="px-2 py-3 text-end whitespace-nowrap tabular-nums">
                  {formatValue(conversation.totalTokens, locale)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length === 0 && (
        <EmptyState
          message={
            activeSearch
              ? localize('com_insights_no_search_results')
              : localize('com_insights_no_data')
          }
        />
      )}
      {showPagination && (
        <div className="border-border-light text-text-secondary mt-3 flex items-center justify-between gap-3 border-t pt-3 text-sm">
          <span>
            {localize('com_insights_page_of', { page: normalizedPage, pages: totalPages })}
          </span>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={isFetching || normalizedPage <= 1}
              onClick={() => setPage((value) => Math.max(1, Math.min(value - 1, totalPages)))}
            >
              {localize('com_ui_prev')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={isFetching || normalizedPage >= totalPages}
              onClick={() => setPage((value) => value + 1)}
            >
              {localize('com_ui_next')}
            </Button>
          </div>
        </div>
      )}
    </Panel>
  );
}

export default function InsightsView() {
  const localize = useLocalize();
  const [urlSearchParams, setUrlSearchParams] = useSearchParams();
  const { i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language ?? 'en';
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const { user } = useAuthContext();
  const { data: startupConfig, isLoading: configLoading } = useGetStartupConfig();
  const [range, setRange] = useState<ShortcutRange>('7d');
  const [customDateRange, setCustomDateRange] = useState<CustomDateRange>();
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pendingAgentIds, setPendingAgentIds] = useState<string[] | null>(null);
  const dateRangeSelectionTimeout = useRef<number>();
  const isSmallScreen = useDrawerViewport();
  const insightsFeatureEnabled = insightsAvailable(startupConfig, user?.role);
  const selectedAgentIds = useMemo(
    () => [...new Set(urlSearchParams.getAll('agentIds').filter(Boolean))].sort(),
    [urlSearchParams],
  );
  const access = useInsightsAccessQuery(user?.id, { enabled: !!user && insightsFeatureEnabled });
  /** A viewer who may read the whole deployment chooses between it and the agents. */
  const canReadAll = access.data?.scopes?.includes('all') === true;
  const scope = canReadAll && urlSearchParams.get('scope') !== 'agents' ? 'all' : 'agents';
  const insightsParams = useMemo<TInsightsParams>(() => {
    const params: TInsightsParams = {
      scope,
      timeZone,
      ...(scope === 'agents' && selectedAgentIds.length > 0 ? { agentIds: selectedAgentIds } : {}),
    };
    if (customDateRange) {
      return {
        ...params,
        range: 'custom',
        fromTimestamp: customDateRange.startDate.toISOString(),
        toTimestamp: customDateRange.endDate.toISOString(),
      };
    }
    return { ...params, range };
  }, [customDateRange, range, scope, selectedAgentIds, timeZone]);
  const displayDateRange = useMemo(
    () => customDateRange ?? getShortcutDateRange(range),
    [customDateRange, range],
  );
  const insights = useInsightsQuery(insightsParams, {
    enabled: !!user && insightsFeatureEnabled && access.isFetched,
    retry: false,
  });
  const latest = useInsightsConversationsQuery(
    { ...insightsParams, page, pageSize: 10, search },
    { enabled: !!user && insightsFeatureEnabled && insights.isSuccess, retry: false },
  );
  const data = insights.data;
  const insightsStatus = responseStatus(insights.error);
  const isRecoveringAgentFilters = shouldRecoverAgentFilters(insightsStatus, selectedAgentIds);
  const agentItems = useMemo(() => {
    if (!data) {
      return [];
    }
    const duplicateNames = new Map<string, number>();
    for (const agent of data.agents) {
      duplicateNames.set(agent.name, (duplicateNames.get(agent.name) ?? 0) + 1);
    }
    return data.agents.map((agent) => ({
      value: agent.id,
      label:
        (duplicateNames.get(agent.name) ?? 0) > 1
          ? `${agent.name} (${agent.id.slice(-6)})`
          : agent.name,
    }));
  }, [data]);
  const effectiveAgentIds = useMemo(
    () => (selectedAgentIds.length > 0 ? selectedAgentIds : agentItems.map((agent) => agent.value)),
    [agentItems, selectedAgentIds],
  );
  const displayedAgentIds = pendingAgentIds ?? effectiveAgentIds;

  useDocumentTitle(`${localize('com_insights_title')} | LibreChat`);

  useEffect(
    () => () => {
      if (dateRangeSelectionTimeout.current != null) {
        window.clearTimeout(dateRangeSelectionTimeout.current);
      }
    },
    [],
  );

  useEffect(() => {
    const trimmedSearch = searchInput.trim().slice(0, INSIGHTS_SEARCH_MAX_LENGTH);
    const nextSearch = trimmedSearch.length >= INSIGHTS_SEARCH_MIN_LENGTH ? trimmedSearch : '';
    if (nextSearch === search) {
      return;
    }
    const timeout = window.setTimeout(() => {
      setSearch(nextSearch);
      setPage(1);
    }, searchDelayMs);
    return () => window.clearTimeout(timeout);
  }, [search, searchInput]);

  useEffect(() => {
    if (!isRecoveringAgentFilters) {
      return;
    }
    setUrlSearchParams(clearAgentFilters(urlSearchParams), { replace: true });
    setPage(1);
  }, [isRecoveringAgentFilters, setUrlSearchParams, urlSearchParams]);

  const kpiCards = useMemo<KpiCardData[]>(() => {
    if (!data) {
      return [];
    }
    return [
      {
        id: 'conversations',
        title: localize('com_insights_total_conversations'),
        description: localize('com_insights_conversations_definition'),
        value: data.summary.totalConversations,
        sparkline: data.timeline.map((row) => ({ date: row.date, value: row.conversations })),
      },
      {
        id: 'users',
        title: localize('com_insights_total_users'),
        value: data.summary.totalUsers,
        sparkline: data.timeline.map((row) => ({ date: row.date, value: row.users })),
      },
      {
        id: 'messages',
        title: localize('com_insights_messages'),
        value: data.summary.totalMessages,
        sparkline: data.timeline.map((row) => ({ date: row.date, value: row.messages })),
      },
      {
        id: 'tokens',
        title: localize('com_insights_total_tokens'),
        value: data.summary.totalTokens,
        sparkline: data.timeline.map((row) => ({ date: row.date, value: row.totalTokens })),
      },
    ];
  }, [data, localize]);

  const handleSelectDateRange = (startDate: Date, endDate: Date) => {
    const validStart = parseValidDate(startDate);
    const validEnd = parseValidDate(endDate);
    if (!validStart || !validEnd) {
      return;
    }
    if (dateRangeSelectionTimeout.current != null) {
      window.clearTimeout(dateRangeSelectionTimeout.current);
    }
    dateRangeSelectionTimeout.current = window.setTimeout(() => {
      setCustomDateRange({
        startDate: new Date(validStart.getTime()),
        endDate: new Date(validEnd.getTime()),
      });
      setPage(1);
      dateRangeSelectionTimeout.current = undefined;
    }, dateRangeSelectionDelayMs);
  };

  const handleAgentSelection = (agentIds: string[]) => {
    if (!data) {
      return;
    }
    if (agentIds.length === 0) {
      setPendingAgentIds([]);
      return;
    }
    setPendingAgentIds(null);
    const normalizedIds = [...new Set(agentIds)].sort();
    const allAgentIds = data.agents.map((agent) => agent.id).sort();
    const nextParams = new URLSearchParams(urlSearchParams);
    nextParams.delete('agentIds');
    if (
      normalizedIds.length !== allAgentIds.length ||
      normalizedIds.some((agentId, index) => agentId !== allAgentIds[index])
    ) {
      for (const agentId of normalizedIds) {
        nextParams.append('agentIds', agentId);
      }
    }
    setUrlSearchParams(nextParams, { replace: true });
    setPage(1);
  };
  const allAgentsDisplayed =
    agentItems.length > 0 && displayedAgentIds.length === agentItems.length;
  const someAgentsDisplayed = displayedAgentIds.length > 0;

  if (
    configLoading ||
    (insightsFeatureEnabled && (insights.isLoading || isRecoveringAgentFilters))
  ) {
    return (
      <div className="bg-surface-primary-alt h-full w-full p-4">
        <LoadingState message={localize('com_insights_loading')} />
      </div>
    );
  }
  if (!insightsFeatureEnabled) {
    return <Navigate to="/c/new" replace />;
  }

  return (
    <div className="bg-surface-primary-alt text-text-primary flex h-full w-full min-w-0 flex-col">
      <header className="bg-surface-primary-alt z-20 flex min-h-14 w-full shrink-0 flex-col gap-3 px-4 py-3 sm:px-5 md:flex-row md:items-center md:justify-between md:px-6 lg:px-8">
        <div className="flex min-w-0 items-center gap-3">
          {isSmallScreen && <OpenSidebar />}
          <h1 className="text-base font-semibold">{localize('com_insights_title')}</h1>
        </div>
        <div className="flex max-w-full flex-wrap items-center gap-2 md:flex-nowrap">
          {canReadAll && (
            <Radio
              size="sm"
              value={scope}
              onChange={(value) => {
                const nextParams = new URLSearchParams(urlSearchParams);
                nextParams.delete('agentIds');
                if (value === 'agents') {
                  nextParams.set('scope', 'agents');
                } else {
                  nextParams.delete('scope');
                }
                setUrlSearchParams(nextParams, { replace: true });
                setPage(1);
              }}
              aria-label={localize('com_insights_scope')}
              options={[
                { value: 'all', label: localize('com_insights_scope_all') },
                { value: 'agents', label: localize('com_insights_scope_agents') },
              ]}
            />
          )}
          {data && scope === 'agents' && (
            <MultiSelect
              placeholder={localize('com_ui_agents')}
              items={agentItems}
              selectedValues={displayedAgentIds}
              setSelectedValues={handleAgentSelection}
              onOpenChange={(open) => {
                if (!open) {
                  setPendingAgentIds(null);
                }
              }}
              disabled={agentItems.length <= 1}
              showSelectedValues
              showItemCheckboxes
              searchPlaceholder={
                agentItems.length > 10 ? localize('com_insights_search_agents') : undefined
              }
              searchEmptyText={localize('com_insights_no_agents_found')}
              className="w-full min-w-0 sm:w-72"
              selectClassName="h-8 w-full rounded border border-border-medium bg-surface-tertiary px-3 py-1 shadow-none hover:border-border-heavy data-[state=open]:border-border-heavy dark:hover:bg-chart-widget-stroke dark:data-[state=open]:bg-chart-widget-stroke"
              itemClassName="rounded-none px-4 py-1.5"
              popoverClassName="max-h-80 rounded border-border-medium px-0 py-2"
              surface="widget"
              renderSelectedValues={(values) => {
                if (values.length === 0) {
                  return localize('com_insights_no_agents_selected');
                }
                if (values.length === agentItems.length) {
                  return localize('com_insights_all_agents', { count: agentItems.length });
                }
                if (values.length === 1) {
                  return agentItems.find((agent) => agent.value === values[0])?.label ?? values[0];
                }
                return localize('com_insights_agents_selected', { count: values.length });
              }}
              popoverHeader={
                <div className="border-border-light border-b">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={
                      displayedAgentIds.length > 0
                        ? localize('com_ui_clear_all')
                        : localize('com_insights_select_all_agents')
                    }
                    className="text-text-primary h-10 w-full justify-start rounded-none px-4 font-medium"
                    onClick={() =>
                      handleAgentSelection(
                        displayedAgentIds.length > 0 ? [] : agentItems.map((agent) => agent.value),
                      )
                    }
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'border-border-xheavy flex size-4 shrink-0 items-center justify-center rounded-sm border',
                        displayedAgentIds.length > 0 && 'bg-surface-inverted text-text-inverted',
                      )}
                    >
                      {allAgentsDisplayed && <Check className="size-3.5" strokeWidth={2} />}
                      {someAgentsDisplayed && !allAgentsDisplayed && (
                        <Minus className="size-3.5" strokeWidth={2} />
                      )}
                    </span>
                    <span>{localize('com_insights_all_agents_label')}</span>
                    {displayedAgentIds.length > 0 &&
                      displayedAgentIds.length < agentItems.length && (
                        <span className="text-text-secondary">({displayedAgentIds.length})</span>
                      )}
                  </Button>
                </div>
              }
            />
          )}
          <div className="border-border-light inline-flex rounded-lg border p-0.5">
            {ranges.map((item) => (
              <Button
                key={item.value}
                size="sm"
                variant="ghost"
                aria-pressed={!customDateRange && range === item.value}
                className={cn(
                  'h-8 rounded-md',
                  !customDateRange && range === item.value && 'bg-surface-active-alt',
                )}
                onClick={() => {
                  if (dateRangeSelectionTimeout.current != null) {
                    window.clearTimeout(dateRangeSelectionTimeout.current);
                    dateRangeSelectionTimeout.current = undefined;
                  }
                  setRange(item.value);
                  setCustomDateRange(undefined);
                  setPage(1);
                }}
              >
                {localize(item.labelKey)}
              </Button>
            ))}
          </div>
          <div className="w-full min-w-0 sm:w-[21.25rem]">
            <LocalizedDateRangePicker
              endDate={displayDateRange.endDate}
              futureDatesDisabled
              labels={{
                apply: localize('com_ui_done'),
                cancel: localize('com_ui_cancel'),
                endDate: localize('com_insights_end_date'),
                invalidRange: localize('com_insights_invalid_date_range', {
                  days: INSIGHTS_MAX_RANGE_DAYS,
                }),
                startDate: localize('com_insights_start_date'),
              }}
              locale={locale}
              maxRangeLength={INSIGHTS_MAX_RANGE_DAYS}
              onSelectDateRange={handleSelectDateRange}
              placeholder={localize('com_insights_date_range_placeholder')}
              startDate={displayDateRange.startDate}
            />
          </div>
        </div>
      </header>
      <main className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
        <div className="flex w-full min-w-0 flex-col gap-3 px-4 pt-4 pb-4 sm:px-5 md:px-6 lg:px-8 lg:pt-8">
          {insights.isLoading && <LoadingState message={localize('com_insights_loading')} />}
          {insights.isError && (
            <Panel className="flex items-center gap-2">
              <AlertCircle className="text-status-error size-4" />
              <span className="text-sm">
                {insightsStatus === 403
                  ? localize('com_insights_forbidden')
                  : localize('com_insights_load_error')}
              </span>
            </Panel>
          )}
          {data && (
            <>
              {/** Use explicit responsive counts: one column on narrow screens,
               *  two through mid-range, and four at xl. This avoids auto-fit's
               *  three-plus-one orphan without making mobile cards too narrow. */}
              <div className="grid w-full grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
                {kpiCards.map((card) => (
                  <KpiCard key={card.id} card={card} locale={locale} />
                ))}
              </div>
              <div className="grid w-full grid-cols-[repeat(auto-fit,minmax(min(100%,36.25rem),1fr))] gap-3">
                <TopUsersTable rows={data.topUsers} localize={localize} locale={locale} />
                <ChurnedUsersTable rows={data.churnedUsers} localize={localize} locale={locale} />
              </div>
              {latest.data && (
                <LatestConversations
                  rows={latest.data.conversations}
                  search={searchInput}
                  activeSearch={search}
                  page={latest.data.page}
                  pages={latest.data.pages}
                  isFetching={latest.isFetching}
                  setPage={setPage}
                  setSearch={setSearchInput}
                  localize={localize}
                  locale={locale}
                />
              )}
              {/* A failed refresh keeps the last rows on screen, so the failure shows beside
                them as well as in their place. */}
              {latest.isError && (
                <Panel className="flex items-center gap-2">
                  <AlertCircle className="text-status-error size-4" />
                  <span className="text-sm">{localize('com_insights_load_error')}</span>
                </Panel>
              )}
              {!latest.data && !latest.isError && (
                <LoadingState message={localize('com_insights_loading')} />
              )}
            </>
          )}
        </div>
      </main>
    </div>
  );
}
