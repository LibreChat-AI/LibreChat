import { labelVariants } from '@librechat/client';
import type { ReactNode, Ref } from 'react';
import { cn } from '~/utils';

interface SectionProps {
  heading: string;
  icon?: ReactNode;
  bare?: boolean;
  children: ReactNode;
  sectionRef?: Ref<HTMLElement>;
}

export default function Section({ heading, icon, bare, children, sectionRef }: SectionProps) {
  return (
    /* A row whose component has nothing to show draws no box, so a section whose rows are all
       like that, such as accounts that are not available, draws no heading over an empty gap. */
    <section ref={sectionRef} className="mb-6 hidden has-[[data-settings-row]:not(:empty)]:block">
      <h3
        className={cn(
          labelVariants({ variant: 'section' }),
          'mb-1 flex items-center gap-1.5',
          bare && 'sr-only',
        )}
      >
        {icon}
        {heading}
      </h3>
      {/* A section is a flat group: the label above and the spacing carry the grouping,
          with no box or divider around its rows. */}
      <div className="text-text-primary text-sm">{children}</div>
    </section>
  );
}
