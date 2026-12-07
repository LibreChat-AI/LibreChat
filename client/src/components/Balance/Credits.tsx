import { useRef, useState } from 'react';
import { useSetAtom } from 'jotai';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronRight, CircleGauge } from 'lucide-react';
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
import SidebarIcon from '~/components/UnifiedSidebar/icons/Icon';
import { openSettingsAtom } from '~/components/Nav/Settings';
import useBalanceSummary from '~/hooks/useBalanceSummary';
import { formatBalanceAmount } from '~/utils/balance';
import { useAuthContext } from '~/hooks/AuthContext';
import useLocalize from '~/hooks/useLocalize';
import cn from '~/utils/cn';

const VALUE_TONE = { ...TONE_TEXT, normal: 'text-text-secondary' };

/** The short form of the card's figure, sized for the end of a nav row. */
function compactValue(state: BalanceState, currency?: CurrencyConfig): string | null {
  if (state.status !== 'success') {
    return null;
  }
  const { display, credits, usedPercent } = state.summary;
  if (display === 'percent') {
    return usedPercent == null ? null : `${100 - usedPercent}%`;
  }
  if (display === 'credits') {
    return new Intl.NumberFormat(undefined, { notation: 'compact' }).format(credits);
  }
  return formatBalanceAmount(credits, display, currency);
}

/** The labeled rail's card: the figure, a thin bar and the reset line, at a glance. */
function Face({
  state,
  currency,
  label,
  value,
  unit,
}: {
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
      <span className="flex items-baseline justify-between gap-2 text-sm">
        <span className="text-text-primary font-medium">{label}</span>
        {state.status === 'loading' && <Skeleton className="h-3 w-12" />}
        {value != null && state.status === 'success' && (
          <span className={cn('font-medium tabular-nums', VALUE_TONE[state.summary.tone])}>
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
        <Detail summary={state.summary} currency={currency} />
      )}
    </>
  );
}

function Detail({ summary, currency }: { summary: BalanceSummary; currency?: CurrencyConfig }) {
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
      <span className="text-text-secondary text-xs">{refill}</span>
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
  const localize = useLocalize();
  const side = inlineSide(useDirection(), 'end');
  const { isAuthenticated } = useAuthContext();
  const queryClient = useQueryClient();
  const { enabled, state, currency } = useBalanceSummary();
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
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
  const value = compactValue(state, currency);
  const card = labels && !mobile;
  /** Without the card, a dot near the limit keeps the state visible */
  const dot = tone !== 'normal' && !card;
  const unit = localize(
    state.status === 'success' && state.summary.display === 'credits'
      ? 'com_ui_usage_credits_left'
      : 'com_ui_usage_left',
  );

  const manage = () => {
    openingSettings.current = pinned;
    setHovered(false);
    setPinned(false);
    openSettings({
      tab: SettingsTabValues.ACCOUNT,
      section: 'billing',
      trigger: triggerRef.current,
    });
  };

  const body = (
    <>
      <div className="p-4">
        <p className="text-text-primary text-sm font-medium">{label}</p>
        <Meter state={state} currency={currency} className="pt-2" />
      </div>
      <div className="border-border-light border-t p-1.5">
        <Button variant="ghost" size="sm" className="w-full justify-between" onClick={manage}>
          {localize('com_ui_manage_usage')}
          <ChevronRight className="size-4 rtl:-scale-x-100" aria-hidden="true" />
        </Button>
      </div>
    </>
  );

  return (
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
              variant={card ? 'meter' : 'nav'}
              size={card ? 'stack' : 'icon'}
              className={cn('relative', card ? 'w-full shrink-0' : 'size-9 shrink-0')}
              aria-label={value != null ? `${label}, ${value} ${unit}` : label}
              data-usage-card={card || undefined}
              onBlur={() => {
                returning.current = false;
              }}
              onPointerEnter={() => {
                returning.current = false;
              }}
              data-testid="account-usage-button"
            >
              {card ? (
                <Face
                  state={state}
                  currency={currency}
                  label={localize('com_ui_current_usage')}
                  value={value}
                  unit={unit}
                />
              ) : (
                <>
                  <SidebarIcon icon={CircleGauge} className="h-5 w-5 shrink-0" />
                  {dot && (
                    <span
                      aria-hidden="true"
                      className={cn(
                        'ring-surface-sidebar absolute end-1.5 top-1.5 size-2 rounded-full ring-2',
                        tone === 'danger' ? 'bg-status-error' : 'bg-status-warning',
                      )}
                    />
                  )}
                </>
              )}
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
}
