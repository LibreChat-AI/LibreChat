import { InfoHoverCard } from '@librechat/client';
import type { ReactNode } from 'react';
import { useLocalize } from '~/hooks';
import { ESide } from '~/common';
import { BetaPill } from './ui';

interface OrchestrationPatternProps {
  icon: ReactNode;
  title: string;
  subtitle: string;
  info: ReactNode;
  beta?: boolean;
  /** Right-aligned status slot: a switch, count pill, etc. */
  trailing?: ReactNode;
  children?: ReactNode;
}

/**
 * One collaboration pattern inside the orchestration hub, rendered as a flat
 * section (no surrounding card): a leading topology icon, a title with optional
 * Beta tag and info popover, a one-line purpose, a trailing status slot, and the
 * pattern's inline configuration body. Sections are separated by dividers, not
 * nested cards.
 */
export default function OrchestrationPattern({
  icon,
  title,
  subtitle,
  info,
  beta,
  trailing,
  children,
}: OrchestrationPatternProps) {
  const localize = useLocalize();

  return (
    <section aria-label={title} className="flex flex-col gap-3 py-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="text-text-secondary mt-0.5 shrink-0" aria-hidden="true">
            {icon}
          </span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex items-center gap-1.5">
              <span className="text-text-primary text-sm font-medium">{title}</span>
              {beta && <BetaPill />}
              <InfoHoverCard side={ESide.Top} label={localize('com_ui_more_info')} content={info} />
            </div>
            <p className="text-text-secondary text-xs">{subtitle}</p>
          </div>
        </div>
        {trailing != null && <div className="flex shrink-0 items-center gap-2">{trailing}</div>}
      </div>
      {children != null && <div className="flex flex-col gap-3">{children}</div>}
    </section>
  );
}
