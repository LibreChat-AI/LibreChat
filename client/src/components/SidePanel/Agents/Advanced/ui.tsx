import { InfoHoverCard, Switch } from '@librechat/client';
import type { ReactNode } from 'react';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useLocalize } from '~/hooks';
import { ESide } from '~/common';
import { cn } from '~/utils';

/** Prominent heading for a top-level settings group (Essentials, Orchestration). */
export const groupHeadingClass = 'text-sm font-semibold text-text-primary';

/** Small count chip, e.g. "2 / 10". */
export function CountPill({ children }: { children: ReactNode }) {
  return (
    <span className="bg-surface-tertiary text-text-secondary text-3xs inline-flex h-4 items-center justify-center rounded-full px-1.5 font-medium whitespace-nowrap tabular-nums">
      {children}
    </span>
  );
}

/**
 * "Beta" accent pill.
 *
 * Semantic `brand-purple` rather than the raw purple ramp: the label renders at
 * 10px on a tinted fill, so it has to keep clearing the text floor on every
 * canvas, and `purple-600/40` edges sit at 1.89:1 on the high contrast light
 * page. A palette utility does not move when the theme does.
 */
export function BetaPill() {
  const localize = useLocalize();
  return (
    <span className="border-brand-purple/40 bg-brand-purple/10 text-brand-purple text-3xs rounded-full border px-1.5 py-0.5 font-medium tracking-wide uppercase">
      {localize('com_ui_beta')}
    </span>
  );
}

interface ToggleSettingProps {
  id: string;
  label: string;
  checked: boolean;
  onCheckedChange: (value: boolean) => void;
  /** Optional explanation shown in a `?` popover next to the label. */
  info?: ReactNode;
}

/**
 * A subordinate on/off setting: a small secondary label, an optional info
 * popover, and a switch on the right. Sits below a pattern title without
 * competing with it for visual weight.
 */
export function ToggleSetting({ id, label, checked, onCheckedChange, info }: ToggleSettingProps) {
  const localize = useLocalize();
  const page = useWorkspace();

  return (
    <div className="flex items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-1.5">
        <label
          htmlFor={id}
          className={cn(
            'text-text-primary text-1xs font-medium',
            page ? 'wrap-anywhere' : 'truncate',
          )}
        >
          {label}
        </label>
        {info != null && (
          <InfoHoverCard
            side={ESide.Top}
            label={
              page ? localize('com_ui_more_info_about', { label }) : localize('com_ui_more_info')
            }
            content={info}
          />
        )}
      </div>
      <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} aria-label={label} />
    </div>
  );
}
