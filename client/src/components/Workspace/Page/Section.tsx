import { createContext, useContext, useEffect, useId, useState } from 'react';
import { ChevronDown, Plus } from 'lucide-react';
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

export const headingClass = 'text-text-primary text-base font-semibold';
const labelClass = 'text-text-primary text-sm font-medium';

/** Set inside a card, where a row's head is the card's title instead of one row of a list. */
export const CardContext = createContext(false);
/** What a part's title is: the heading of a whole card it fills alone, or of one part of it. */
export const HeadingContext = createContext<'h2' | 'h3'>('h3');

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
        {info != null && <InfoHoverCard text={info} />}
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
  invalid = false,
  children,
}: {
  title: string;
  summary?: string;
  /** Something inside needs correcting, which opens the group and keeps it open. */
  invalid?: boolean;
  children: ReactNode;
}) {
  const headingId = useId();
  /** Inside a card the group is one of its parts, so its title is one level down. */
  const card = useContext(CardContext);
  const Heading = card ? 'h3' : 'h2';
  const [open, setOpen] = useState(invalid);
  useEffect(() => {
    if (invalid) {
      setOpen(true);
    }
  }, [invalid]);
  return (
    <Collapsible open={open} onOpenChange={(next) => setOpen(next || invalid)} asChild>
      <section aria-labelledby={headingId} className="min-w-0">
        <Heading id={headingId}>
          <CollapsibleTrigger asChild>
            <Button variant="disclosure" size="sm" className="-mx-3 w-[calc(100%+1.5rem)]">
              <span className={card ? cn(labelClass, 'shrink-0') : headingClass}>{title}</span>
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
        </Heading>
        <CollapsibleContent motion="height">
          <div className="pt-2">{children}</div>
        </CollapsibleContent>
      </section>
    </Collapsible>
  );
}

/** The rows of one section. */
export function Rows({ children }: { children: ReactNode }) {
  return <div className="flex flex-col">{children}</div>;
}

/** The head of one row: what it is, an info button for what it does, and one control. The
 *  row shows only these, so its height never depends on what the row holds. */
export function RowHead({
  id,
  label,
  info,
  infoContent,
  inline = false,
  children,
}: {
  id?: string;
  label: ReactNode;
  /** What the row is for, shown in a hover card from the info button beside the title. */
  info?: string;
  /** Rich hover card content in place of the plain `info` text; `info` then names the button. */
  infoContent?: ReactNode;
  /** Sets the control right after the title instead of at the row's far end, for a row
   *  that spans a wide column where the far end is a long way from its title. */
  inline?: boolean;
  children?: ReactNode;
}) {
  const card = useContext(CardContext);
  const Heading = useContext(HeadingContext);
  return (
    <div
      className={cn(
        'flex items-center gap-x-3',
        /* A card can be too narrow for its title and a wide control, which then goes below. */
        card ? 'min-h-8 flex-wrap gap-y-1' : 'min-h-12',
      )}
    >
      <div
        className={cn(
          'flex min-w-0 items-center gap-1.5',
          !card && 'py-2',
          !inline && (card ? 'flex-auto' : 'flex-1'),
        )}
      >
        <Heading id={id} className={card ? headingClass : labelClass}>
          {label}
        </Heading>
        {info != null &&
          (infoContent != null ? (
            <InfoHoverCard label={info} content={infoContent} />
          ) : (
            <InfoHoverCard text={info} />
          ))}
      </div>
      {children}
    </div>
  );
}

/** The one way to add to a row, always at the end of its head. */
export function AddButton({
  label,
  showLabel = false,
  onClick,
  disabled,
}: {
  label: string;
  showLabel?: boolean;
  onClick?: ComponentProps<'button'>['onClick'];
  disabled?: boolean;
}) {
  const localize = useLocalize();
  const card = useContext(CardContext);
  return (
    <Button
      type="button"
      variant="section-add"
      /* In a card the button's text ends on the inner edge, where the fields below it end. */
      className={card ? 'shrink-0 last:-me-2' : 'shrink-0'}
      aria-label={label}
      data-return-focus
      disabled={disabled}
      onClick={onClick}
    >
      <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
      {showLabel ? label : localize('com_ui_add')}
    </Button>
  );
}
