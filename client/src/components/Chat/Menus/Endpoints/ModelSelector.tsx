import React, { useMemo } from 'react';
import { TooltipAnchor } from '@librechat/client';
import type { ModelSelectorProps } from '~/common';
import {
  renderModelSpecs,
  renderEndpoints,
  renderSearchResults,
  renderCustomGroups,
} from './components';
import { ModelSelectorProvider, useModelSelectorContext } from './ModelSelectorContext';
import { useShortcutAriaKey, useShortcutHint } from '~/hooks/useKeyboardShortcuts';
import { ModelSelectorChatProvider } from './ModelSelectorChatContext';
import { getSelectedIcon, getDisplayValue } from './utils';
import { activateCatalog } from '~/hooks/useCatalogWarmup';
import { useLocalize, useLocalizedConfig } from '~/hooks';
import { CustomMenu as Menu } from './CustomMenu';
import { isModelSelectorShown } from './shown';
import DialogManager from './DialogManager';

function activateSelectorCatalogs(open: boolean) {
  if (!open) return;
  activateCatalog('models');
  activateCatalog('agents');
  activateCatalog('assistants');
}

/** How the selector presents itself as a field of a form, where the chat header's own
 *  identity (its shortcut, its test id, its hug-the-content width) does not apply. */
export interface ModelSelectorField {
  /** The trigger's id, so a label can point at it. */
  id: string;
  invalid?: boolean;
  describedBy?: string;
  /** The id of the visible label beside the field. The trigger is then named by that
   *  label and its own current value, the way a form select is. */
  labelledBy?: string;
  /** Extra classes for the selector's popovers, the endpoint list and its submenus. */
  popoverClassName?: string;
}

export function ModelSelectorContent({ field }: { field?: ModelSelectorField } = {}) {
  const localize = useLocalize();
  const getLocalizedValue = useLocalizedConfig();
  const modelSelectorHint = useShortcutHint('openModelSelector', localize('com_ui_select_model'));
  const modelSelectorAriaKey = useShortcutAriaKey('openModelSelector');

  const {
    // LibreChat
    agentsMap,
    modelSpecs,
    mappedEndpoints,
    endpointsConfig,
    // State
    searchValue,
    searchResults,
    selectedValues,
    // Functions
    setSearchValue,
    setSelectedValues,
    // Dialog
    keyDialogOpen,
    onOpenChange,
    keyDialogEndpoint,
  } = useModelSelectorContext();

  const selectedIcon = useMemo(
    () =>
      getSelectedIcon({
        mappedEndpoints: mappedEndpoints ?? [],
        selectedValues,
        modelSpecs,
        endpointsConfig,
        agentsMap,
      }),
    [mappedEndpoints, selectedValues, modelSpecs, endpointsConfig, agentsMap],
  );
  const selectedDisplayValue = useMemo(
    () =>
      getDisplayValue({
        localize,
        getLocalizedValue,
        agentsMap,
        modelSpecs,
        selectedValues,
        mappedEndpoints,
      }),
    [localize, getLocalizedValue, agentsMap, modelSpecs, selectedValues, mappedEndpoints],
  );

  /** Label first, then the value shown in the trigger, so it reads "Model, gpt-4o". */
  const valueId = field ? `${field.id}-value` : undefined;
  const labelledBy = field?.labelledBy ? `${field.labelledBy} ${valueId}` : undefined;
  const button = (
    <button
      id={field?.id}
      type={field ? 'button' : undefined}
      data-testid={field ? 'model-field-button' : 'model-selector-button'}
      aria-keyshortcuts={field ? undefined : modelSelectorAriaKey}
      aria-describedby={field?.describedBy}
      className={
        field
          ? 'border-border-light bg-presentation text-text-primary hover:bg-surface-active-alt rounded-theme-control flex h-9 w-full max-w-full items-center gap-2 border px-3 py-2 text-sm'
          : 'border-border-light bg-presentation text-text-primary hover:bg-surface-active-alt rounded-theme-control flex h-9 max-w-full items-center gap-2 border px-3 py-2 text-sm'
      }
      aria-labelledby={labelledBy}
      aria-label={labelledBy ? undefined : localize('com_ui_select_model')}
    >
      {selectedIcon && React.isValidElement(selectedIcon) && (
        <div className="flex shrink-0 items-center justify-center overflow-hidden">
          {selectedIcon}
        </div>
      )}
      <span id={valueId} className="truncate text-start">
        {selectedDisplayValue}
      </span>
    </button>
  );
  /** A form field is named by the label beside it, so a hint over it would only repeat
   *  that label; the chat header has no label and keeps the hint and its shortcut. */
  const trigger = field ? (
    button
  ) : (
    <TooltipAnchor
      aria-label={localize('com_ui_select_model')}
      description={modelSelectorHint}
      render={button}
    />
  );

  return (
    <div
      className={
        field
          ? 'relative flex w-full min-w-0 flex-col gap-2'
          : 'relative flex max-w-[60vw] min-w-0 flex-col items-center gap-2 sm:max-w-xs'
      }
    >
      <Menu
        className={field ? 'justify-start' : undefined}
        popoverClassName={field?.popoverClassName}
        onOpenChange={activateSelectorCatalogs}
        values={selectedValues}
        onValuesChange={(values: Record<string, any>) => {
          setSelectedValues({
            endpoint: values.endpoint || '',
            model: values.model || '',
            modelSpec: values.modelSpec || '',
          });
        }}
        onSearch={(value) => setSearchValue(value)}
        combobox={<input id={field ? `${field.id}-search` : 'model-search'} placeholder=" " />}
        comboboxLabel={localize('com_endpoint_search_models')}
        trigger={trigger}
      >
        {searchResults ? (
          renderSearchResults(searchResults, localize, searchValue)
        ) : (
          <>
            {/* Render ungrouped modelSpecs (no group field) */}
            {renderModelSpecs(
              modelSpecs?.filter((spec) => !spec.group) || [],
              selectedValues.modelSpec || '',
            )}
            {/* Render endpoints (will include grouped specs matching endpoint names) */}
            {renderEndpoints(mappedEndpoints ?? [])}
            {/* Render custom groups (specs with group field not matching any endpoint) */}
            {renderCustomGroups(modelSpecs || [], mappedEndpoints ?? [])}
          </>
        )}
      </Menu>
      <DialogManager
        keyDialogOpen={keyDialogOpen}
        onOpenChange={onOpenChange}
        endpointsConfig={endpointsConfig || {}}
        keyDialogEndpoint={keyDialogEndpoint || undefined}
      />
    </div>
  );
}

export default function ModelSelector({ startupConfig }: ModelSelectorProps) {
  if (!isModelSelectorShown(startupConfig)) {
    return null;
  }

  return (
    <ModelSelectorChatProvider>
      <ModelSelectorProvider startupConfig={startupConfig}>
        <ModelSelectorContent />
      </ModelSelectorProvider>
    </ModelSelectorChatProvider>
  );
}
