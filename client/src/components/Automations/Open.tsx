import { LayoutList } from 'lucide-react';
import { TooltipAnchor, buttonVariants } from '@librechat/client';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** The header link out to the Automations page, styled as the section's other header buttons. */
export default function Open() {
  const localize = useLocalize();
  const label = localize('com_ui_automations_open');
  return (
    <TooltipAnchor
      description={label}
      render={
        <GuardedLink
          to="/automations"
          aria-label={label}
          className={cn(buttonVariants({ variant: 'section-add', size: 'icon-xs' }), 'shrink-0')}
        >
          <LayoutList className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
        </GuardedLink>
      }
    />
  );
}
