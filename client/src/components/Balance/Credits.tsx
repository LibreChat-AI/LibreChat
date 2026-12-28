import { useId, useRef, useState } from 'react';
import { useSetAtom } from 'jotai';
import { ArrowUpRight } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { ContextGauge as Gauge } from '@librechat/chat/components';
import { QueryKeys, SettingsTabValues } from 'librechat-data-provider';
import {
  Button,
  Popover,
  Progress,
  Skeleton,
  HoverCard,
  PopoverContent,
  PopoverPortal,
  PopoverTrigger,
  HoverCardPortal,
  HoverCardContent,
  HoverCardTrigger,
} from '@librechat/client';
import type { BalanceState } from '~/hooks/useBalanceSummary';
import type { BalanceSummary, CurrencyConfig } from '~/utils';
import Meter, { TONE_TEXT, TONE_VARIANT, useRefillText } from './Meter';
import useDirection, { inlineSide } from '~/hooks/Nav/useDirection';
import { openSettingsAtom } from '~/components/Nav/Settings';
import useBalanceSummary from '~/hooks/useBalanceSummary';
import { useAuthContext } from '~/hooks/AuthContext';
import { usageFigure } from '~/utils/balance';
import useLocalize from '~/hooks/useLocalize';
import cn from '~/utils/cn';

/** The labeled rail's card: the figure, a thin bar and the reset line, at a glance. */
function Face({
  id,
  state,
  currency,
  label,
  value,
  unit,
}: {
  id: string;
  state: BalanceState;
  currency?: CurrencyConfig;
  label: string;
  value: string | null;
  unit: string;
}) {
  if (state.status === 'error' || state.status === 'empty') {
    return <span className="text-text-primary text-sm font-medium">{label}</span>;
  }
  return (
    <>
      <span className="flex flex-wrap items-baseline justify-between gap-x-2 text-sm">
        <span className="text-text-primary font-medium">{label}</span>
        {state.status === 'loading' && <Skeleton className="h-3 w-12" />}
        {value != null && state.status === 'success' && (
          <span
            className={cn(
              'min-w-0 font-medium wrap-anywhere tabular-nums',
              TONE_TEXT[state.summary.tone],
            )}
          >
            {value} <span className="text-text-secondary text-xs font-normal">{unit}</span>
          </span>
        )}
      </span>
      {state.status === 'loading' ? (
        <>
          <Skeleton className="h-1.5 w-full rounded-full" />
          <Skeleton className="h-3 w-24" />
        </>
      ) : (
        <Detail id={id} summary={state.summary} currency={currency} />
      )}
    </>
  );
}

function Detail({
  id,
  summary,
  currency,
}: {
  id: string;
  summary: BalanceSummary;
  currency?: CurrencyConfig;
}) {
  const refill = useRefillText(summary, currency);
  const { usedPercent, tone } = summary;
  return (
    <>
      {usedPercent != null && (
        <Progress
          value={usedPercent}
          aria-hidden="true"
          variant={TONE_VARIANT[tone]}
          className="h-1.5"
        />
      )}
      <span id={id} className="text-text-secondary text-xs">
        {refill}
      </span>
    </>
  );
}

interface CreditsProps {
  /** The icon-only header control of the mobile drawer */
  mobile?: boolean;
  /** Show the labeled rail's usage card instead of the compact icon row */
  labels?: boolean;
}

/**
 * Account usage in the rail. Hover or focus previews the details in a hover card; a
 * click, tap or Enter opens the same details in a popover. A hover card is not
 * keyboard-reachable (Radix takes its content out of the tab order), so the popover is
 * what makes "Manage usage" reachable without a pointer.
 */
export default function Credits({ mobile = false, labels = false }: CreditsProps) {
  const id = useId();
  const localize = useLocalize();
  const side = inlineSide(useDirection(), 'end');
  const { isAuthenticated } = useAuthContext();
  const queryClient = useQueryClient();
  const { enabled, state, currency } = useBalanceSummary();
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLButtonElement>(null);
  const openingSettings = useRef(false);
  /** Closing the popover returns focus to the row, which would reopen the preview */
  const returning = useRef(false);
  const openSettings = useSetAtom(openSettingsAtom);

  const refetch = () =>
    void queryClient.refetchQueries(
      {
        queryKey: [QueryKeys.balance],
        exact: true,
        type: 'active',
        predicate: (query) => query.isStale() || query.state.status === 'error',
      },
      { cancelRefetch: false },
    );

  if (!enabled || !isAuthenticated || state.status === 'empty') {
    return null;
  }

  const label = localize('com_ui_usage');
  const tone = state.status === 'success' ? state.summary.tone : 'normal';
  const figure = state.status === 'success' ? usageFigure(state.summary, currency) : null;
  const value = figure?.value ?? null;
  const unit = figure ? localize(figure.unit) : '';
  /** The card and the details are a glance, so an amount too long to read at once reads short
   *  (98.1B); the labels keep the exact one, and Settings shows it in full. */
  const glance = state.status === 'success' ? usageFigure(state.summary, currency, true) : null;
  const rail = !mobile;
  const used = state.status === 'success' ? state.summary.usedPercent : null;

  const manage = () => {
    openingSettings.current = pinned;
    setHovered(false);
    setPinned(false);
    openSettings({
      tab: SettingsTabValues.ACCOUNT,
      section: 'billing',
      trigger: (labels && !mobile ? cardRef : triggerRef).current,
    });
  };

  /** The card already shows what the details would (an amount from a billion credits reads short
   *  on both, and its name keeps the exact one), so it goes straight to the usage settings: no
   *  preview to open, and no hover fill that would suggest one. */
  const card = (
    <Button
      ref={cardRef}
      variant="meter"
      size="stack"
      className="shrink-0"
      aria-label={`${label}${value != null ? `, ${value} ${unit}` : ''}, ${localize('com_ui_manage_usage')}`}
      aria-describedby={state.status === 'success' ? id : undefined}
      data-usage-card
      data-testid={labels ? 'account-usage-button' : undefined}
      tabIndex={labels ? undefined : -1}
      onClick={manage}
    >
      <Face
        id={id}
        state={state}
        currency={currency}
        label={localize('com_ui_current_usage')}
        value={glance?.value ?? null}
        unit={unit}
      />
    </Button>
  );

  const body = (
    <>
      <div className="p-4">
        <p className="text-text-primary text-sm font-medium">{label}</p>
        <Meter state={state} currency={currency} compact className="pt-2" />
      </div>
      <div className="border-border-light border-t p-1.5">
        <Button variant="ghost" size="sm" className="w-full justify-between" onClick={manage}>
          {localize('com_ui_manage_usage')}
          <ArrowUpRight className="size-4 rtl:-scale-x-100" aria-hidden="true" />
        </Button>
      </div>
    </>
  );

  const ring = (
    <Popover
      open={pinned}
      onOpenChange={(next) => {
        setPinned(next);
        returning.current = !next;
        if (next) {
          setHovered(false);
          refetch();
        }
      }}
    >
      <HoverCard
        open={hovered && !pinned}
        openDelay={150}
        closeDelay={100}
        onOpenChange={(next) => {
          if (next && returning.current) {
            return;
          }
          setHovered(next);
          if (next) {
            refetch();
          }
        }}
      >
        <HoverCardTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              ref={triggerRef}
              variant="nav"
              size="icon"
              className="size-9 shrink-0"
              aria-label={value != null ? `${label}, ${value} ${unit}` : label}
              onBlur={() => {
                returning.current = false;
              }}
              onPointerEnter={() => {
                returning.current = false;
              }}
              data-testid={rail && labels ? undefined : 'account-usage-button'}
            >
              <Gauge percent={used ?? 0} indeterminate={used == null} tone={tone} />
            </Button>
          </PopoverTrigger>
        </HoverCardTrigger>
        <HoverCardPortal>
          <HoverCardContent
            size="flush"
            side={mobile ? 'bottom' : side}
            align="end"
            sideOffset={8}
            collisionPadding={8}
            className="w-72"
          >
            {body}
          </HoverCardContent>
        </HoverCardPortal>
      </HoverCard>
      <PopoverPortal>
        <PopoverContent
          side={mobile ? 'bottom' : side}
          align="end"
          sideOffset={8}
          collisionPadding={8}
          aria-label={localize('com_ui_account_usage')}
          className="w-72 max-w-[calc(100vw-1rem)]"
          onCloseAutoFocus={(event) => {
            if (openingSettings.current) {
              event.preventDefault();
              openingSettings.current = false;
            }
          }}
        >
          {body}
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  );

  if (!rail) {
    return ring;
  }

  /** Both faces stay mounted so the rail can cross-fade them with its labels: the card keeps
   *  its labeled width while the rail grows, so its text never reflows mid-animation. */
  return (
    <div data-sidebar-usage="" className="relative">
      <div
        data-sidebar-usage-card=""
        aria-hidden={!labels}
        inert={labels ? undefined : ('' as unknown as boolean)}
      >
        {card}
      </div>
      <div
        data-sidebar-usage-ring=""
        aria-hidden={labels}
        inert={labels ? ('' as unknown as boolean) : undefined}
      >
        {ring}
      </div>
    </div>
  );
}
