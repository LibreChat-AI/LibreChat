import { useId } from 'react';
import { InfoHoverCard } from '@librechat/client';
import type { ReactNode } from 'react';

/** One group of the builder: an uppercase heading, an optional Info hint and an action at
 *  its end, then the group's rows. Groups are set apart by spacing, never by a divider. */
export default function Group({
  title,
  info,
  action,
  children,
}: {
  title: string;
  info?: string;
  action?: ReactNode;
  children?: ReactNode;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <div className="flex min-h-8 items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <h3
            id={headingId}
            className="text-text-secondary text-2xs truncate font-medium tracking-wide uppercase"
          >
            {title}
          </h3>
          {info != null && <InfoHoverCard text={info} />}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}
