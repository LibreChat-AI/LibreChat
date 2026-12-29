import React, { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { useParams } from 'react-router-dom';
import { Constants, QueryKeys, isAgentsEndpoint } from 'librechat-data-provider';
import { Button, Skeleton, TooltipAnchor, fieldControl } from '@librechat/client';
import type { ModelSelectorProps } from '~/common';
import {
  renderModelSpecs,
  renderEndpoints,
  renderSearchResults,
  renderCustomGroups,
} from './components';
import { ModelSelectorChatProvider, useModelSelectorChatContext } from './ModelSelectorChatContext';
import { useAnyFetching, useGetEndpointsQuery, useGetStartupConfig } from '~/data-provider';
import { isModelSelectorResolving, readTriggerWidth, writeTriggerWidth } from './bounds';
import { ModelSelectorProvider, useModelSelectorContext } from './ModelSelectorContext';
import { useShortcutAriaKey, useShortcutHint } from '~/hooks/useKeyboardShortcuts';
import { useTargetContext } from '~/Providers/TargetContext';
import { getSelectedIcon, getDisplayValue } from './utils';
import { activateCatalog } from '~/hooks/useCatalogWarmup';
import { useLocale } from '~/Providers/LocaleContext';
import { CustomMenu as Menu } from './CustomMenu';
import { isModelSelectorShown } from './shown';
import DialogManager from './DialogManager';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

function activateSelectorCatalogs(open: boolean) {
  if (!open) return;
  activateCatalog('models');
  activateCatalog('agents');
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
  /** Draws the trigger as the form's other selects, instead of as the chat header's control. */
  select?: boolean;
}

export function ModelSelectorContent({
  field,
  resolving = false,
  agentGone = false,
}: {
  field?: ModelSelectorField;
  resolving?: boolean;
  agentGone?: boolean;
} = {}) {
  const localize = useLocalize();
  const lang = useLocale();
  const modelSelectorHint = useShortcutHint('openModelSelector', localize('com_ui_select_model'));
  const modelSelectorAriaKey = useShortcutAriaKey('openModelSelector');
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [cachedWidth, setCachedWidth] = useState<number | null>(() =>
    field ? null : readTriggerWidth(),
  );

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
        lang,
        agentsMap,
        modelSpecs,
        selectedValues,
        mappedEndpoints,
        agentGone,
      }),
    [localize, lang, agentsMap, modelSpecs, selectedValues, mappedEndpoints, agentGone],
  );

  const showSkeleton = !field && resolving;
  const hasSelection = Boolean(selectedValues.endpoint || selectedValues.modelSpec);

  useLayoutEffect(() => {
    if (field || resolving || !hasSelection) {
      return;
    }
    const width = buttonRef.current?.getBoundingClientRect().width;
    if (width != null && width > 0) {
      writeTriggerWidth(width);
      setCachedWidth(readTriggerWidth());
    }
  }, [field, resolving, hasSelection, selectedDisplayValue, selectedIcon]);

  /** The open popover takes its name from the trigger, which it finds by id. */
  const triggerId = useId();
  /** Label first, then the value shown in the trigger, so it reads "Model, gpt-4o". */
  const valueId = field ? `${field.id}-value` : undefined;
  const labelledBy = field?.labelledBy ? `${field.labelledBy} ${valueId}` : undefined;
  /** Starts with the text on the button, so it can be found by voice and says what is active. */
  const selectLabel = localize('com_ui_select_model');
  const label =
    showSkeleton || !selectedDisplayValue || selectedDisplayValue === selectLabel
      ? selectLabel
      : `${selectedDisplayValue}, ${selectLabel}`;
  const value = (
    <>
      {selectedIcon && React.isValidElement(selectedIcon) && (
        <div
          aria-hidden="true"
          className="flex size-5 shrink-0 items-center justify-center overflow-hidden"
        >
          {selectedIcon}
        </div>
      )}
      <span id={valueId} dir="auto" className="min-w-0 truncate text-start">
        {selectedDisplayValue}
      </span>
    </>
  );
  const button = field?.select ? (
    <button
      ref={buttonRef}
      id={field.id}
      type="button"
      data-testid="model-field-button"
      aria-describedby={field.describedBy}
      aria-labelledby={labelledBy}
      aria-label={labelledBy ? undefined : label}
      className={cn(
        fieldControl,
        'hover:bg-surface-hover popup-open:bg-surface-hover items-center justify-start gap-2',
        field.invalid && 'border-border-destructive',
      )}
    >
      {value}
      <Ariakit.MenuButtonArrow className="ms-auto shrink-0" />
    </button>
  ) : (
    <Button
      size="sm"
      variant="header-action"
      ref={buttonRef}
      id={field?.id ?? triggerId}
      type={field ? 'button' : undefined}
      data-testid={field ? 'model-field-button' : 'model-selector-button'}
      aria-busy={showSkeleton || undefined}
      aria-keyshortcuts={field ? undefined : modelSelectorAriaKey}
      aria-describedby={field?.describedBy}
      className="h-9 w-full max-w-full justify-start"
      aria-labelledby={labelledBy}
      aria-label={labelledBy ? undefined : label}
    >
      {showSkeleton ? (
        <>
          <Skeleton
            aria-hidden="true"
            data-testid="model-selector-skeleton"
            className="size-5 shrink-0 rounded-full"
          />
          <Skeleton aria-hidden="true" className="h-4 w-11 min-w-0 flex-1 rounded-sm" />
          <span className="sr-only">{localize('com_ui_select_model')}</span>
        </>
      ) : (
        value
      )}
    </Button>
  );
  /** A form field is named by the label beside it, so a hint over it would only repeat
   *  that label; the chat header has no label and keeps the hint and its shortcut. */
  const trigger = field ? (
    button
  ) : (
    <TooltipAnchor aria-label={label} description={modelSelectorHint} render={button} />
  );

  return (
    <div
      style={showSkeleton && cachedWidth != null ? { width: `${cachedWidth}px` } : undefined}
      className={cn(
        'relative flex min-w-0 flex-col gap-2',
        field ? 'w-full' : 'max-w-[60vw] sm:max-w-xs',
        showSkeleton && cachedWidth == null && 'sm:min-w-[8.5rem]',
      )}
    >
      <Menu
        className={field?.select ? undefined : 'justify-start'}
        styledTrigger={field?.select}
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
        listRole={searchResults ? 'listbox' : 'tree'}
        combobox={<input id={field ? `${field.id}-search` : 'model-search'} />}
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

function ChatModelSelectorContent({ startupConfig }: ModelSelectorProps) {
  const { conversationId: routeConversationId } = useParams();
  const startupQuery = useGetStartupConfig();
  const endpointsQuery = useGetEndpointsQuery();
  const {
    endpoint: chatEndpoint,
    model: chatModel,
    spec: chatSpec,
    agent_id: chatAgentId,
  } = useModelSelectorChatContext();
  const { selectedValues, mappedEndpoints, modelSpecs, agentsMap } = useModelSelectorContext();
  const { selected: target } = useTargetContext();
  const rolesFetching = useAnyFetching({ queryKey: [QueryKeys.roles] });
  /** A refetch of a loaded catalog has nothing left to settle, and neither has another endpoint's. */
  const modelsFetching = useAnyFetching({
    queryKey: [QueryKeys.models, ...(selectedValues.endpoint ? [selectedValues.endpoint] : [])],
    predicate: (query) => query.state.data === undefined,
  });
  const isConcreteRoute =
    routeConversationId != null &&
    routeConversationId !== '' &&
    routeConversationId !== Constants.NEW_CONVO;
  const convoFetching = useAnyFetching({
    queryKey: [QueryKeys.conversation, routeConversationId ?? ''],
  });
  const chatSelection = useMemo(() => {
    let resolvedChatModel = chatModel || '';
    if (isAgentsEndpoint(chatEndpoint) && chatAgentId) {
      resolvedChatModel = chatAgentId;
    }
    return {
      endpoint: chatEndpoint || '',
      model: resolvedChatModel,
      modelSpec: chatSpec || '',
    };
  }, [chatEndpoint, chatModel, chatSpec, chatAgentId]);

  const resolving = isModelSelectorResolving({
    selectedValues,
    chatSelection,
    mappedEndpoints: mappedEndpoints ?? [],
    modelSpecs: modelSpecs ?? [],
    agentsMap,
    startupLoading:
      startupConfig == null && startupQuery.isLoading && startupQuery.failureCount === 0,
    endpointsLoading: endpointsQuery.isLoading && endpointsQuery.failureCount === 0,
    rolesFetching,
    modelsFetching,
    agentPending: target?.pending,
    routeConversationPending: isConcreteRoute && convoFetching,
  });

  return (
    <ModelSelectorContent
      resolving={resolving}
      agentGone={target?.missing === true || target?.denied === true}
    />
  );
}

export default function ModelSelector({ startupConfig }: ModelSelectorProps) {
  if (!isModelSelectorShown(startupConfig)) {
    return null;
  }

  return (
    <ModelSelectorChatProvider>
      <ModelSelectorProvider startupConfig={startupConfig}>
        <ChatModelSelectorContent startupConfig={startupConfig} />
      </ModelSelectorProvider>
    </ModelSelectorChatProvider>
  );
}
