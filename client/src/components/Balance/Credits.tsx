import { useRef, useState } from 'react';
import { useSetAtom } from 'jotai';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronRight, CircleGauge } from 'lucide-react';
import { QueryKeys, SettingsTabValues } from 'librechat-data-provider';
import {
  Button,
  Popover,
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
import type { CurrencyConfig } from '~/utils';
import useDirection, { inlineSide } from '~/hooks/Nav/useDirection';
import SidebarIcon from '~/components/UnifiedSidebar/icons/Icon';
import { openSettingsAtom } from '~/components/Nav/Settings';
import useBalanceSummary from '~/hooks/useBalanceSummary';
import { formatBalanceAmount } from '~/utils/balance';
import { useAuthContext } from '~/hooks/AuthContext';
import useLocalize from '~/hooks/useLocalize';
import Meter, { TONE_TEXT } from './Meter';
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

interface CreditsProps {
  /** The icon-only header control of the mobile drawer */
  mobile?: boolean;
  /** Show the row's label and value, as the other labeled rail rows do */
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
  /** Without the row's label and value, a dot near the limit keeps the state visible */
  const dot = tone !== 'normal' && (mobile || !labels);
  const showLabel = !mobile;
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
              variant="nav"
              size={labels && !mobile ? 'nav-row' : 'icon'}
              className={cn('relative', labels && !mobile ? 'w-full shrink-0' : 'size-9 shrink-0')}
              aria-label={value != null ? `${label}, ${value} ${unit}` : label}
              onBlur={() => {
                returning.current = false;
              }}
              onPointerEnter={() => {
                returning.current = false;
              }}
              data-testid="account-usage-button"
            >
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
              {showLabel && (
                <span
                  data-sidebar-navigation-label=""
                  data-sidebar-label-fill=""
                  aria-hidden={!labels}
                  className="flex items-center justify-between gap-2 pe-2"
                >
                  <span>{label}</span>
                  {state.status === 'loading' && <Skeleton className="h-3 w-7" />}
                  {value != null && (
                    <span className={cn('text-xs tabular-nums', VALUE_TONE[tone])}>{value}</span>
                  )}
                </span>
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
