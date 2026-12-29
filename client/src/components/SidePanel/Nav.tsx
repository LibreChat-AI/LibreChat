import { memo, Suspense } from 'react';
import { useAtomValue } from 'jotai';
import { Spinner } from '@librechat/client';
import { EModelEndpoint } from 'librechat-data-provider';
import type { NavLink } from '~/common';
import { retainedPanelAtom, PanelShownContext } from '~/Providers/ActivePanelContext';
import { useActivePanel, resolveActivePanel } from '~/Providers';
import { PanelTransition } from '~/components/ui';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** Panels load on first open; on a slow link the fetch would otherwise leave the panel blank. */
function PanelLoading() {
  const localize = useLocalize();
  return (
    <div role="status" className="text-text-secondary flex flex-1 items-center justify-center py-8">
      <Spinner size={20} />
      <span className="sr-only">{localize('com_ui_loading')}</span>
    </div>
  );
}

/** Folding the sidebar away renders `Nav`; the panel it holds has nothing new to draw for that. */
const PanelBody = memo(function PanelBody({
  Component,
}: {
  Component: NonNullable<NavLink['Component']>;
}) {
  return <Component />;
});

export default function Nav({
  links,
  expanded = true,
}: {
  links: NavLink[];
  /** False while the sidebar has its panel folded away. */
  expanded?: boolean;
}) {
  const { active } = useActivePanel();
  const effectiveActive = resolveActivePanel(active, links);
  const retained = useAtomValue(retainedPanelAtom);
  return (
    <div
      className={cn(
        'text-text-primary flex h-full min-h-0 flex-col overflow-x-hidden overflow-y-auto',
        /* Panel disclosures change direction instantly. Keep color feedback and busy indicators. */
        '[&_svg.lucide]:transition-colors motion-reduce:[&_svg.lucide]:transition-none [&_svg.lucide:not(.animate-spin)]:animate-none',
        /* The builder grows and shrinks as sections open; reserving the scrollbar's band keeps the
           column from losing its width in one step the moment the scrollbar appears. */
        effectiveActive === EModelEndpoint.agents && 'scrollbar-gutter-stable',
      )}
    >
      <Suspense fallback={<PanelLoading />}>
        {links.map((link) => {
          const shown = link.id === effectiveActive;
          if (!link.Component || (!shown && link.id !== retained)) {
            return null;
          }
          return (
            <PanelTransition
              key={link.id}
              id={link.id}
              instant
              hidden={!shown}
              className="flex min-h-0 flex-1 flex-col"
            >
              <PanelShownContext.Provider value={expanded && shown}>
                <PanelBody Component={link.Component} />
              </PanelShownContext.Provider>
            </PanelTransition>
          );
        })}
      </Suspense>
    </div>
  );
}
