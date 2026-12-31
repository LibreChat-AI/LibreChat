import React from 'react';
import { Pin, PinOff } from 'lucide';
import { CheckCircle2 } from 'lucide-react';
import { MorphIcon } from '@librechat/client';
import { VisuallyHidden } from '@ariakit/react';
import { resolveLocalizedString } from 'librechat-data-provider';
import type { TModelSpec } from 'librechat-data-provider';
import { useFavorites, useLocalize, useIsActiveItem } from '~/hooks';
import { useModelSelectorContext } from '../ModelSelectorContext';
import OverflowTooltip from '~/components/ui/OverflowTooltip';
import { CustomMenuItem as MenuItem } from '../CustomMenu';
import { useLocale } from '~/Providers/LocaleContext';
import { cn, getSpecAgentAvatarURL } from '~/utils';
import SpecDescription from './SpecDescription';
import SpecIcon from './SpecIcon';

interface ModelSpecItemProps {
  spec: TModelSpec;
  isSelected: boolean;
  /** Set when the sibling model list is virtualized; see `VirtualizedModelList`. */
  posInSet?: number;
  setSize?: number;
}

export function ModelSpecItem({ spec, isSelected, posInSet, setSize }: ModelSpecItemProps) {
  const localize = useLocalize();
  const lang = useLocale();
  const { handleSelectSpec, endpointsConfig, agentsMap, viewerName } = useModelSelectorContext();
  const { isFavoriteSpec, toggleFavoriteSpec } = useFavorites();
  const { showIconInMenu = true } = spec;
  const agentAvatarURL = getSpecAgentAvatarURL(spec, agentsMap);

  const { ref: itemRef, isActive } = useIsActiveItem<HTMLDivElement>();

  const isFavorite = isFavoriteSpec(spec.name);
  const label = resolveLocalizedString(spec.label, lang, spec.name) || spec.name;
  const description =
    spec.description != null
      ? resolveLocalizedString(spec.description, lang, '') || undefined
      : undefined;

  const handleFavoriteClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    toggleFavoriteSpec(spec.name);
  };

  return (
    <OverflowTooltip
      description={label}
      side="top"
      focusOutline="hidden"
      tabIndex={-1}
      render={
        <MenuItem
          ref={itemRef}
          onClick={() => handleSelectSpec(spec)}
          aria-selected={isSelected || undefined}
          aria-posinset={posInSet}
          aria-setsize={setSize}
          className="group flex w-full cursor-pointer items-center justify-between rounded-lg px-2 text-sm"
        >
          <div
            className={cn(
              'flex w-full min-w-0 gap-2 px-1 py-1',
              description ? 'items-start' : 'items-center',
            )}
          >
            {showIconInMenu && (
              <div className="shrink-0">
                <SpecIcon
                  currentSpec={spec}
                  endpointsConfig={endpointsConfig}
                  agentAvatarURL={agentAvatarURL}
                />
              </div>
            )}
            <div className="flex min-w-0 flex-col items-start gap-1">
              <span data-overflow-target="" dir="auto" className="max-w-full truncate">
                {label}
              </span>
              <SpecDescription description={description} viewerName={viewerName} />
            </div>
          </div>
          <button
            type="button"
            tabIndex={isActive ? 0 : -1}
            onClick={handleFavoriteClick}
            aria-label={isFavorite ? localize('com_ui_unpin') : localize('com_ui_pin')}
            className={cn(
              'hover:bg-surface-hover focus-visible:ring-focus-control text-text-secondary -me-1 rounded-sm p-1.5 focus-visible:ring-2 focus-visible:outline-hidden focus-visible:ring-inset',
              isFavorite
                ? 'visible'
                : // Visible by default so it's tappable on touch (no hover to
                  // reveal it); only hidden-until-hover where no pointer is coarse,
                  // so a 2-in-1's touchscreen keeps it beside its hovering trackpad.
                  // A hover-gated child would otherwise make the whole item
                  // hover-dependent, so the first tap only reveals it and a second
                  // tap is needed to select (the iOS double-tap).
                  'no-touch:invisible group-focus-within:visible group-hover:visible group-data-[active-item]:visible',
            )}
          >
            <MorphIcon icon={isFavorite ? PinOff : Pin} className="h-4 w-4" />
          </button>
          {isSelected && (
            <>
              <CheckCircle2
                className="text-text-primary size-4 shrink-0 self-center"
                aria-hidden="true"
              />
              <VisuallyHidden>{localize('com_a11y_selected')}</VisuallyHidden>
            </>
          )}
        </MenuItem>
      }
    />
  );
}

export function renderModelSpecs(specs: TModelSpec[], selectedSpec: string) {
  if (!specs || specs.length === 0) {
    return null;
  }

  return specs.map((spec) => (
    <ModelSpecItem key={spec.name} spec={spec} isSelected={selectedSpec === spec.name} />
  ));
}
