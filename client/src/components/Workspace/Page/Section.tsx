import { useId, useState } from 'react';
import { ChevronDown, Info, Plus } from 'lucide-react';
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  InfoHoverCard,
  disclosureChevronVariants,
} from '@librechat/client';
import type { ComponentProps, ReactNode } from 'react';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const headingClass = 'text-text-primary text-base font-semibold';

/** A named group of the page. Every zone opens with one, so their first lines align. */
export function Section({
  title,
  info,
  action,
  children,
  className,
  ...rest
}: {
  title: string;
  /** What the section is for, shown in a hover card from the info button beside the title. */
  info?: string;
  /** Sits at the end of the heading row, such as an Add button or a status. */
  action?: ReactNode;
  children: ReactNode;
  className?: string;
} & Omit<ComponentProps<'section'>, 'title' | 'children' | 'className'>) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={cn('min-w-0', className)} {...rest}>
      <div className="mb-2 flex min-h-8 items-center gap-2">
        <h2 id={headingId} className={headingClass}>
          {title}
        </h2>
        {info != null && (
          <InfoHoverCard text={info}>
            <Info className="text-text-tertiary size-3.5" aria-hidden="true" />
          </InfoHoverCard>
        )}
        {action != null && <div className="ms-auto flex shrink-0 items-center gap-2">{action}</div>}
      </div>
      {children}
    </section>
  );
}

/** A group that stays folded until it is needed, showing its current value while closed. */
export function Disclosure({
  title,
  summary,
  children,
}: {
  title: string;
  summary?: string;
  children: ReactNode;
}) {
  const headingId = useId();
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} asChild>
      <section aria-labelledby={headingId} className="min-w-0">
        <h2 id={headingId}>
          <CollapsibleTrigger asChild>
            <Button variant="disclosure" size="sm" className="-mx-3 w-[calc(100%+1.5rem)]">
              <span className={headingClass}>{title}</span>
              {summary != null && !open && (
                <span className="text-text-secondary ms-auto truncate text-xs font-normal">
                  {summary}
                </span>
              )}
              <ChevronDown
                className={disclosureChevronVariants({
                  expanded: open,
                  className: cn('size-4', (summary == null || open) && 'ms-auto'),
                })}
                aria-hidden="true"
              />
            </Button>
          </CollapsibleTrigger>
        </h2>
        <CollapsibleContent motion="height">
          <div className="pt-2">{children}</div>
        </CollapsibleContent>
      </section>
    </Collapsible>
  );
}

/** The rows of one section, separated by a hairline. */
export function Rows({ children }: { children: ReactNode }) {
  return <div className="divide-border-light flex flex-col divide-y">{children}</div>;
}

/** The head of one row: what it is, an info button for what it does, and one control. The
 *  row shows only these, so its height never depends on what the row holds. */
export function RowHead({
  id,
  label,
  info,
  inline = false,
  children,
}: {
  id?: string;
  label: ReactNode;
  /** What the row is for, shown in a hover card from the info button beside the title. */
  info?: string;
  /** Sets the control right after the title instead of at the row's far end, for a row
   *  that spans a wide column where the far end is a long way from its title. */
  inline?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-12 items-center gap-3">
      <div className={cn('flex min-w-0 items-center gap-1.5 py-2', !inline && 'flex-1')}>
        <h3 id={id} className="text-text-primary text-sm font-medium">
          {label}
        </h3>
        {info != null && (
          <InfoHoverCard text={info}>
            <Info className="text-text-tertiary size-3.5" aria-hidden="true" />
          </InfoHoverCard>
        )}
      </div>
      {children}
    </div>
  );
}

/** The one way to add to a row, always at the end of its head. */
export function AddButton({
  label,
  onClick,
  disabled,
}: {
  label: string;
  onClick?: () => void;
  disabled?: boolean;
}) {
  const localize = useLocalize();
  return (
    <Button
      type="button"
      variant="section-add"
      className="shrink-0"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
    >
      <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
      {localize('com_ui_add')}
    </Button>
  );
}
