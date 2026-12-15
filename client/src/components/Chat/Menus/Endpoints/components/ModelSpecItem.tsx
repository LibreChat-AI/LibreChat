import React from 'react';
import { Pin, PinOff } from 'lucide';
import { MorphIcon, TooltipAnchor } from '@librechat/client';
import { resolveLocalizedString } from 'librechat-data-provider';
import type { TModelSpec } from 'librechat-data-provider';
import { useFavorites, useLocalize, useIsActiveItem } from '~/hooks';
import { useModelSelectorContext } from '../ModelSelectorContext';
import OverflowTooltip from '~/components/ui/OverflowTooltip';
import { CustomMenuItem as MenuItem } from '../CustomMenu';
import { useLocale } from '~/Providers/LocaleContext';
import { cn, getSpecAgentAvatarURL } from '~/utils';
import SpecDescription from './SpecDescription';
import SelectedMark from './SelectedMark';
import keepPinFocus from './refocus';
import SpecIcon from './SpecIcon';

/**
 * A spec row's hint. A spec with a description shows it on hover and focus, which keeps every
 * row one line tall; one without shows its own name only when that name is cut off.
 */
/** A tooltip's markup allows no images, so a configured description that has them stays under
 *  the name, sanitized for media as before, instead of moving into the tooltip. */
const hasMedia = (description?: string) => description != null && /<img\b/i.test(description);

/** A spec row's name, with its description beneath only when that description has images. */
export function SpecLabel({ label, description }: { label: string; description?: string }) {
  if (!hasMedia(description)) {
    return (
      <span data-overflow-target="" dir="auto" className="min-w-0 truncate">
        {label}
      </span>
    );
  }
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      <span data-overflow-target="" dir="auto" className="max-w-full truncate">
        {label}
      </span>
      <SpecDescription description={description} />
    </div>
  );
}

export function SpecTooltip({
  label,
  description,
  render,
}: {
  label: string;
  description?: string;
  render: React.ReactElement;
}) {
  if (description && !hasMedia(description)) {
    return (
      <TooltipAnchor
        description={description}
        enableHTML={description.trim().startsWith('<')}
        side="top"
        focusOutline="hidden"
        tabIndex={-1}
        render={render}
      />
    );
  }
  return (
    <OverflowTooltip
      description={label}
      side="top"
      focusOutline="hidden"
      tabIndex={-1}
      render={render}
    />
  );
}

interface ModelSpecItemProps {
  spec: TModelSpec;
  isSelected: boolean;
  /** Set when the sibling model list is virtualized; see `VirtualizedModelList`. */
  posInSet?: number;
  setSize?: number;
  /** Where every row is pinned, the pin shows on hover like an unpinned one, not on every row. */
  quietPin?: boolean;
}

export function ModelSpecItem({
  spec,
  isSelected,
  posInSet,
  setSize,
  quietPin = false,
}: ModelSpecItemProps) {
  const localize = useLocalize();
  const lang = useLocale();
  const { handleSelectSpec, endpointsConfig, agentsMap } = useModelSelectorContext();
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

  const pinKey = `spec:${spec.name}`;
  const handleFavoriteClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    toggleFavoriteSpec(spec.name);
    keepPinFocus(e.currentTarget, pinKey);
  };

  return (
    <SpecTooltip
      label={label}
      description={description}
      render={
        <MenuItem
          ref={itemRef}
          onClick={() => handleSelectSpec(spec)}
          data-pin-key={pinKey}
          aria-selected={isSelected || undefined}
          aria-posinset={posInSet}
          aria-setsize={setSize}
          className="group flex w-full cursor-pointer items-center justify-between rounded-lg px-2 text-sm"
        >
          <div className="flex w-full min-w-0 items-center gap-2 px-1 py-1">
            {showIconInMenu && (
              <div className="shrink-0">
                <SpecIcon
                  currentSpec={spec}
                  endpointsConfig={endpointsConfig}
                  agentAvatarURL={agentAvatarURL}
                />
              </div>
            )}
            <SpecLabel label={label} description={description} />
          </div>
          <button
            type="button"
            tabIndex={isActive ? 0 : -1}
            onClick={handleFavoriteClick}
            aria-label={isFavorite ? localize('com_ui_unpin') : localize('com_ui_pin')}
            className={cn(
              'hover:bg-surface-hover focus-visible:ring-ring-primary text-text-secondary rounded-md p-1 focus-visible:ring-2 focus-visible:outline-hidden focus-visible:ring-inset',
              isFavorite && !quietPin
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
          {isSelected && <SelectedMark />}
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
