import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useIsFetching } from '@tanstack/react-query';
import { Skeleton, TooltipAnchor } from '@librechat/client';
import { Constants, QueryKeys, isAgentsEndpoint } from 'librechat-data-provider';
import type { ModelSelectorProps } from '~/common';
import {
  SkeletonRows,
  PinnedItems,
  renderModelSpecs,
  renderEndpoints,
  renderSearchResults,
  renderCustomGroups,
} from './components';
import { ModelSelectorChatProvider, useModelSelectorChatContext } from './ModelSelectorChatContext';
import { isModelSelectorResolving, readTriggerWidth, writeTriggerWidth } from './bounds';
import { ModelSelectorProvider, useModelSelectorContext } from './ModelSelectorContext';
import { useShortcutAriaKey, useShortcutHint } from '~/hooks/useKeyboardShortcuts';
import { useGetEndpointsQuery, useGetStartupConfig } from '~/data-provider';
import { CustomMenu as Menu, CustomMenuGroup } from './CustomMenu';
import { getSelectedIcon, getDisplayValue } from './utils';
import { activateCatalog } from '~/hooks/useCatalogWarmup';
import { useLocale } from '~/Providers/LocaleContext';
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
}

/** The menu's Presets section: ungrouped specs, then the spec groups that match no endpoint.
 *  Specs grouped under an endpoint's name stay in that endpoint's submenu. */
function Presets() {
  const localize = useLocalize();
  const { modelSpecs, mappedEndpoints, selectedValues } = useModelSelectorContext();
  const presets = [
    ...(renderModelSpecs(
      modelSpecs?.filter((spec) => !spec.group) || [],
      selectedValues.modelSpec || '',
    ) ?? []),
    ...renderCustomGroups(modelSpecs || [], mappedEndpoints ?? []),
  ];
  if (!presets.length) {
    return null;
  }
  return <CustomMenuGroup label={localize('com_ui_presets')}>{presets}</CustomMenuGroup>;
}

export function ModelSelectorContent({
  field,
  resolving = false,
}: {
  field?: ModelSelectorField;
  resolving?: boolean;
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
    endpointsLoading,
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
      }),
    [localize, lang, agentsMap, modelSpecs, selectedValues, mappedEndpoints],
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

  /** Label first, then the value shown in the trigger, so it reads "Model, gpt-4o". */
  const valueId = field ? `${field.id}-value` : undefined;
  const labelledBy = field?.labelledBy ? `${field.labelledBy} ${valueId}` : undefined;
  const button = (
    <button
      ref={buttonRef}
      id={field?.id}
      type={field ? 'button' : undefined}
      data-testid={field ? 'model-field-button' : 'model-selector-button'}
      aria-busy={showSkeleton || undefined}
      aria-keyshortcuts={field ? undefined : modelSelectorAriaKey}
      aria-describedby={field?.describedBy}
      className={cn(
        'border-border-light bg-presentation text-text-primary hover:bg-surface-active-alt rounded-theme-control flex h-9 w-full max-w-full items-center gap-2 border px-3 py-2 text-sm',
        !field && 'justify-start',
      )}
      aria-labelledby={labelledBy}
      aria-label={labelledBy ? undefined : localize('com_ui_select_model')}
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
        <>
          {selectedIcon && React.isValidElement(selectedIcon) && (
            <div className="flex size-5 shrink-0 items-center justify-center overflow-hidden">
              {selectedIcon}
            </div>
          )}
          <span id={valueId} dir="auto" className="min-w-0 truncate text-start">
            {selectedDisplayValue}
          </span>
        </>
      )}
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
      style={showSkeleton && cachedWidth != null ? { width: `${cachedWidth}px` } : undefined}
      className={cn(
        'relative flex min-w-0 flex-col gap-2',
        field ? 'w-full' : 'max-w-[60vw] sm:max-w-xs',
        showSkeleton && cachedWidth == null && 'sm:min-w-[8.5rem]',
      )}
    >
      <Menu
        className="justify-start"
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
        combobox={<input id={field ? `${field.id}-search` : 'model-search'} />}
        comboboxLabel={localize('com_endpoint_search_models')}
        trigger={trigger}
      >
        {searchResults ? (
          renderSearchResults(searchResults, localize, searchValue)
        ) : (
          <>
            <PinnedItems />
            <Presets />
            <CustomMenuGroup label={localize('com_ui_providers')}>
              {/* Endpoints, each holding the specs grouped under its name */}
              {!mappedEndpoints?.length && endpointsLoading ? (
                <SkeletonRows />
              ) : (
                renderEndpoints(mappedEndpoints ?? [])
              )}
            </CustomMenuGroup>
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
  const rolesFetching = useIsFetching({ queryKey: [QueryKeys.roles] }) > 0;
  /** A refetch of a loaded catalog has nothing left to settle, and neither has another endpoint's. */
  const modelsFetching =
    useIsFetching({
      queryKey: [QueryKeys.models, ...(selectedValues.endpoint ? [selectedValues.endpoint] : [])],
      predicate: (query) => query.state.data === undefined,
    }) > 0;
  const isConcreteRoute =
    routeConversationId != null &&
    routeConversationId !== '' &&
    routeConversationId !== Constants.NEW_CONVO;
  const convoFetching =
    useIsFetching({
      queryKey: [QueryKeys.conversation, routeConversationId ?? ''],
    }) > 0;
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
    routeConversationPending: isConcreteRoute && convoFetching,
  });

  return <ModelSelectorContent resolving={resolving} />;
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
