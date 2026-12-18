import React, { useMemo } from 'react';
import { Pin, PinOff } from 'lucide';
import { EarthIcon } from 'lucide-react';
import { isAgentsEndpoint } from 'librechat-data-provider';
import { MorphIcon, useImageLoad } from '@librechat/client';
import type { Endpoint } from '~/common';
import { resolveProviderIcon, resolveFallbackProvider } from '~/hooks/Endpoint/useProviderIcon';
import { createEndpointIcon } from '~/hooks/Endpoint/useEndpoints';
import { useModelSelectorContext } from '../ModelSelectorContext';
import OverflowTooltip from '~/components/ui/OverflowTooltip';
import { CustomMenuItem as MenuItem } from '../CustomMenu';
import useActiveItem from '../useActiveItem';
import SelectedMark from './SelectedMark';
import { getModelName } from '../utils';
import { useLocalize } from '~/hooks';
import keepPinFocus from './refocus';
import { cn } from '~/utils';

interface EndpointModelItemProps {
  modelId: string | null;
  endpoint: Endpoint;
  /** Resolved by the parent from the same array it maps, so the row does not rescan it. */
  isGlobal?: boolean;
  isFavorite: boolean;
  onToggleFavorite: (modelId: string) => void;
  /**
   * Only set when the list is virtualized. The mounted rows are then a small window over
   * a much larger set, so the position a screen reader would infer from the DOM is wrong;
   * these carry the real position and total. Left undefined otherwise, where the DOM holds
   * every option and the implicit values are already correct.
   */
  posInSet?: number;
  setSize?: number;
  /** A quiet note after the name, such as the provider of a row in the picker's Pinned list. */
  detail?: string;
  /** Where every row is pinned, the pin shows on hover like an unpinned one, not on every row. */
  quietPin?: boolean;
}

function EndpointModelItemComponent({
  modelId,
  endpoint,
  isGlobal = false,
  isFavorite,
  onToggleFavorite,
  posInSet,
  setSize,
  detail,
  quietPin = false,
}: EndpointModelItemProps) {
  const localize = useLocalize();
  const { handleSelectModel, selectedValues, endpointsConfig } = useModelSelectorContext();
  const {
    endpoint: selectedEndpoint,
    model: selectedModel,
    modelSpec: selectedSpec,
  } = selectedValues;
  const isSelected =
    !selectedSpec && selectedEndpoint === endpoint.value && selectedModel === modelId;

  const { ref: itemRef, isActive } = useActiveItem<HTMLDivElement>();

  const avatarUrl = endpoint?.modelIcons?.[modelId ?? ''] || null;
  const modelName = getModelName(endpoint, modelId) ?? modelId;

  const pinKey = `${endpoint.value}:${modelId}`;
  const handleFavoriteClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!modelId) {
      return;
    }
    onToggleFavorite(modelId);
    keepPinFocus(e.currentTarget, pinKey);
  };

  const isAgent = isAgentsEndpoint(endpoint.value);

  const avatarImage = useImageLoad(avatarUrl);

  /** A gateway lists models from many makers, so each row shows its own maker's mark. */
  const modelIcon = useMemo(
    () =>
      isAgent || !modelId
        ? null
        : createEndpointIcon(
            endpoint.value,
            resolveProviderIcon({ endpoint: endpoint.value, endpointsConfig }),
            modelId,
            resolveFallbackProvider({ endpoint: endpoint.value, endpointsConfig }),
          ),
    [isAgent, endpoint.value, endpointsConfig, modelId],
  );

  const renderAvatar = () => {
    if (avatarImage.showImage && avatarImage.src != null) {
      const label = modelName ?? '';
      return (
        <div className="flex h-5 w-5 shrink-0 items-center justify-center overflow-hidden rounded-full">
          <img
            key={avatarImage.src}
            ref={avatarImage.imgRef}
            src={avatarImage.src}
            alt={label}
            aria-hidden={label === '' ? true : undefined}
            className="h-full w-full object-cover"
            onLoad={avatarImage.onLoad}
            onError={avatarImage.onError}
          />
        </div>
      );
    }
    /** Decorative: the row is named by the model, and the mark would prefix that name. */
    const content = isAgent ? endpoint.icon : modelIcon;
    if (!content) {
      return null;
    }
    return (
      <div
        aria-hidden={isAgent ? undefined : true}
        className="flex h-5 w-5 shrink-0 items-center justify-center overflow-hidden rounded-full"
      >
        {content}
      </div>
    );
  };

  return (
    <OverflowTooltip
      description={modelName ?? ''}
      side="top"
      focusOutline="hidden"
      tabIndex={-1}
      render={
        <MenuItem
          ref={itemRef}
          onClick={() => handleSelectModel(endpoint, modelId ?? '')}
          data-pin-key={pinKey}
          aria-selected={isSelected || undefined}
          aria-posinset={posInSet}
          aria-setsize={setSize}
          className="group flex w-full cursor-pointer items-center justify-between rounded-lg px-2 text-sm"
        >
          <div className="flex w-full min-w-0 items-center gap-2 px-1 py-1">
            {renderAvatar()}
            <span
              data-overflow-target=""
              dir={isAgent ? 'auto' : 'ltr'}
              className="min-w-0 truncate"
            >
              {modelName}
            </span>
            {isGlobal && (
              <EarthIcon className="text-surface-submit ms-1 size-4 shrink-0" aria-hidden="true" />
            )}
            {detail && (
              <span dir="auto" className="text-text-secondary shrink-0 truncate text-xs">
                {detail}
              </span>
            )}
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
            {/* Keyed so a recycled virtualized row swaps rather than morphs the pin. */}
            <MorphIcon key={modelId} icon={isFavorite ? PinOff : Pin} className="h-4 w-4" />
          </button>
          {isSelected && <SelectedMark />}
        </MenuItem>
      }
    />
  );
}

export const EndpointModelItem = React.memo(EndpointModelItemComponent);

/**
 * Above this many rows the list is windowed. Below it, rendering everything keeps
 * Ariakit's composite registry complete, so arrow-key navigation and typeahead
 * reach every row — which is the behaviour virtualization has to work to preserve.
 */
export const VIRTUALIZE_THRESHOLD = 100;

export function renderEndpointModels(
  endpoint: Endpoint | null,
  models: Array<{ name: string; isGlobal?: boolean }>,
  filteredModels?: string[],
  endpointIndex?: number,
  favorites?: {
    isFavorite: (modelId: string) => boolean;
    onToggleFavorite: (modelId: string) => void;
  },
  /** Declared positions for rows that share a listbox with a virtualized list. */
  positions?: { offset: number; setSize: number },
) {
  if (!endpoint) {
    return null;
  }
  const modelsToRender = filteredModels || models.map((model) => model.name);
  const indexSuffix = endpointIndex != null ? `-${endpointIndex}` : '';
  const isFavorite = favorites?.isFavorite ?? (() => false);
  const onToggleFavorite = favorites?.onToggleFavorite ?? (() => {});

  /** `models` carries `isGlobal`; without this map each row rescanned the whole
   *  array to recover it, which is quadratic in the number of agents. */
  const globalByName = new Map(models.map((model) => [model.name, model.isGlobal ?? false]));

  return modelsToRender.map((modelId, modelIndex) => (
    <EndpointModelItem
      key={`${endpoint.value}${indexSuffix}-${modelId}-${modelIndex}`}
      modelId={modelId}
      endpoint={endpoint}
      isGlobal={globalByName.get(modelId) ?? false}
      isFavorite={isFavorite(modelId)}
      onToggleFavorite={onToggleFavorite}
      posInSet={positions ? positions.offset + modelIndex + 1 : undefined}
      setSize={positions?.setSize}
    />
  ));
}
