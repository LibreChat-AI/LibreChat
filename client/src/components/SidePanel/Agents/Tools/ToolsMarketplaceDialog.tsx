import { useState, useMemo, useCallback, useRef, useLayoutEffect } from 'react';
import { useFormContext } from 'react-hook-form';
import { OGDialog, OGDialogContent, OGDialogDescription, useToastContext } from '@librechat/client';
import {
  isActionTool,
  MemoryAccess,
  Constants,
  Permissions,
  PermissionTypes,
  AgentCapabilities,
  removeCodeExecutionCaller,
} from 'librechat-data-provider';
import type { AgentItem, AgentItemKind, ItemFilter } from './items/types';
import type { CapabilityFileCounts } from './items/capabilities';
import type { AgentForm } from '~/common';
import {
  useLocalize,
  useHasAccess,
  useToolFavorites,
  useAgentCapabilities,
  useMCPServerManager,
} from '~/hooks';
import {
  itemKey,
  mcpAllToken,
  mcpServerToken,
  matchesMcpServer,
  mcpServerIds,
} from './items/selectors';
import { useAgentFileEntries, useAgentItems, useUninstallToolCredentials } from './hooks';
import useLoadFailure, { useStaleFailure, joinFailures } from '~/hooks/useLoadFailure';
import MarketplaceSidebar, { CreateTool, LibraryHeader } from './MarketplaceSidebar';
import { computeToggleAction, replaceOtherArtifacts } from './items/mutations';
import { setSubagentsEnabled, removeHandoffs } from './items/orchestration';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useDeferDefault } from '~/hooks/Agents/useMCPToolOptions';
import { requiresFileManagerRemoval } from './items/capabilities';
import AddMcpServerDialog from './ItemDialog/AddMcpServerDialog';
import { useGetToolFavoritesQuery } from '~/data-provider';
import MarketplaceCatalog from './MarketplaceCatalog';
import { useAgentPanelContext } from '~/Providers';
import useLibrarySearch from './useLibrarySearch';
import ItemDialog from './ItemDialog/ItemDialog';
import { applyFilter } from './items/filtering';
import { NEW_ACTION_ID } from './items/types';
import { LoadError } from '~/components/ui';
import { getMcpStatus } from './items/auth';
import { builtinName } from './items/names';
import { isEphemeralAgent } from '~/common';

interface ToolsMarketplaceDialogProps {
  open: boolean;
  triggerRef?: React.RefObject<HTMLButtonElement>;
  onOpenChange: (open: boolean) => void;
  agentId: string;
}

type View = NonNullable<ItemFilter['view']>;
type Kind = AgentItemKind | 'all';

export default function ToolsMarketplaceDialog({
  open,
  triggerRef,
  onOpenChange,
  agentId,
}: ToolsMarketplaceDialogProps) {
  const workspace = useWorkspace();
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { getValues, setValue } = useFormContext<AgentForm>();
  const {
    agentsConfig,
    catalogFailure,
    mcpToolsLoading,
    regularTools,
    actions,
    availableMCPServersMap,
    mcpServersMap,
  } = useAgentPanelContext();
  const uninstallToolCredentials = useUninstallToolCredentials();

  /** Skills are excluded here — they have their own picker (`SkillsDialog`). */
  const { catalog, selected: selectedItems, tools } = useAgentItems({ agentId });

  const { favoriteKeys, toggle: toggleFavorite } = useToolFavorites();
  const { defaultDeferLoadingEnabled } = useAgentCapabilities(
    agentsConfig?.capabilities,
    agentsConfig?.defaultDeferLoading,
  );
  const applyDeferDefault = useDeferDefault(defaultDeferLoadingEnabled);

  const [view, setView] = useState<View>('marketplace');
  const [kind, setKind] = useState<Kind>('all');
  const { search, setSearch, searchRef, onEscapeKeyDown } = useLibrarySearch();
  const [createRef, setCreateRef] = useState<React.RefObject<HTMLButtonElement>>();
  const scroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [search, kind, view]);
  const [detailItem, setDetailItem] = useState<AgentItem | null>(null);
  const [addMcpOpen, setAddMcpOpen] = useState(false);

  const mcpAllowed = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.USE,
  });
  const { getServerStatusIconProps } = useMCPServerManager({
    observeToolAuthorization: open && mcpAllowed,
  });
  const favorites = useGetToolFavoritesQuery({ enabled: false });
  const favoritesError = useLoadFailure(favorites);
  const staleFavorites = useStaleFailure(favorites);
  const failure = joinFailures(
    catalogFailure ?? null,
    view === 'favorites' ? (favoritesError ?? staleFavorites) : null,
  );
  const loading =
    !failure &&
    (regularTools == null ||
      actions == null ||
      (mcpAllowed && (mcpToolsLoading || availableMCPServersMap == null)) ||
      (view === 'favorites' && favorites.isLoading));

  const handleCreateNew = useCallback(
    (createKind: 'mcp' | 'action', trigger: React.RefObject<HTMLButtonElement>) => {
      setCreateRef(trigger);
      if (createKind === 'mcp') {
        setAddMcpOpen(true);
        return;
      }
      /** Actions are persisted against the agent id, so an unsaved agent has
       * nothing to attach them to — surface the save-first error instead of
       * letting the editor fail on submit. */
      if (isEphemeralAgent(agentId)) {
        showToast({ message: localize('com_agents_no_agent_id_error'), status: 'error' });
        return;
      }
      setDetailItem({
        kind: 'action',
        id: NEW_ACTION_ID,
        name: localize('com_ui_new_action'),
        description: '',
        iconKey: 'action',
        endpointCount: 0,
      });
    },
    [agentId, localize, showToast],
  );

  // A deleted plugin has no catalog entry. Only allow removing its stored
  // selection. Server tokens and disabled native capabilities have their own rules.
  const [original] = useState(() => Array.from(new Set(tools)));
  const unavailable = useMemo(() => {
    if (loading || failure || !agentsConfig?.capabilities?.includes(AgentCapabilities.tools))
      return [];
    const known = new Set(catalog.map((item) => item.id));
    return original.filter(
      (id) =>
        !known.has(id) &&
        !isActionTool(id) &&
        !mcpServersMap.has(id) &&
        !builtinName(id) &&
        !id.includes(Constants.mcp_delimiter) &&
        !id.startsWith('mcp_'),
    );
  }, [loading, failure, agentsConfig, catalog, original, mcpServersMap]);

  const selectedIds = useMemo(() => new Set(selectedItems.map(itemKey)), [selectedItems]);
  const { knowledgeFiles, codeFiles } = useAgentFileEntries();
  const fileCounts: CapabilityFileCounts = useMemo(
    () => ({ knowledge_files: knowledgeFiles.length, code_files: codeFiles.length }),
    [knowledgeFiles, codeFiles],
  );

  const localizeSearch = workspace ? 'com_ui_no_results_found' : 'com_ui_tools_search_no_results';
  const counts = useMemo(
    () =>
      workspace
        ? undefined
        : {
            builtin: catalog.filter((i) => i.kind === 'builtin').length,
            tool: catalog.filter((i) => i.kind === 'tool').length,
            mcp: catalog.filter((i) => i.kind === 'mcp').length,
            skill: 0,
            action: catalog.filter((i) => i.kind === 'action').length,
          },
    [catalog, workspace],
  );

  const filtered = useMemo(
    () =>
      applyFilter(
        catalog,
        { search, kind, category: 'all', view },
        { favoritedIds: favoriteKeys, localize },
      ),
    [catalog, search, kind, view, favoriteKeys, localize],
  );

  const removeTool = useCallback(
    (id: string) => {
      setValue(
        'tools',
        (getValues('tools') ?? []).filter((tool) => tool !== id),
        { shouldDirty: true },
      );
      uninstallToolCredentials(id);
    },
    [getValues, setValue, uninstallToolCredentials],
  );

  const handleToggle = useCallback(
    (item: AgentItem) => {
      const selected = selectedIds.has(itemKey(item));
      /** A file-backed built-in cannot be switched off by its flag while it holds
       * files — the row would stay selected and the save would disagree with it — so
       * send the user to the dialog that manages those files, as the tools list does. */
      if (selected && item.kind === 'builtin' && requiresFileManagerRemoval(item.id, fileCounts)) {
        setDetailItem(item);
        return;
      }
      const patch = computeToggleAction(item, { selected });
      const replaced = replaceOtherArtifacts(patch, {
        artifacts: getValues('artifacts'),
        tools: getValues('tools'),
      });
      if (replaced.artifacts != null) {
        setValue(AgentCapabilities.artifacts, replaced.artifacts, { shouldDirty: true });
      }
      if (replaced.tools) {
        setValue('tools', replaced.tools, { shouldDirty: true });
      }
      switch (patch.type) {
        case 'configure':
          setDetailItem(item);
          break;
        case 'subagents':
          setValue(
            'subagents',
            setSubagentsEnabled(getValues('subagents'), patch.enabled, agentsConfig?.capabilities),
            { shouldDirty: true },
          );
          break;
        case 'graphs-remove':
          setValue(
            'subagents',
            { ...getValues('subagents'), graphsEnabled: false },
            { shouldDirty: true },
          );
          break;
        case 'handoffs-remove':
          setValue('edges', removeHandoffs(getValues('edges')), { shouldDirty: true });
          break;
        case 'builtin':
          setValue(patch.field as keyof AgentForm, patch.value as never, { shouldDirty: true });
          if (patch.field === AgentCapabilities.execute_code && patch.value === false) {
            setValue('tool_options', removeCodeExecutionCaller(getValues('tool_options')), {
              shouldDirty: true,
            });
          }
          /** "Never" wins over the tool, so adding the tool takes it back. */
          if (
            patch.field === AgentCapabilities.memory &&
            patch.value === true &&
            getValues('memory_access') === MemoryAccess.none
          ) {
            setValue('memory_access', null, { shouldDirty: true });
          }
          break;
        case 'tool-add': {
          const current = (getValues('tools') ?? []) as string[];
          setValue('tools', Array.from(new Set([...current, patch.id])), { shouldDirty: true });
          break;
        }
        case 'tool-remove':
          removeTool(patch.id);
          break;
        case 'mcp-add': {
          if (item.kind !== 'mcp') break;
          const toolIds =
            item.server.requestScoped || !item.server.tools?.length
              ? [mcpAllToken(item.id)]
              : (item.server.tools ?? []).map((t) => t.tool_id);
          const current = (getValues('tools') ?? []) as string[];
          setValue(
            'tools',
            Array.from(new Set([...current, mcpServerToken(item.id), ...toolIds])),
            { shouldDirty: true },
          );
          /** A wildcard attachment names no tools, so it has no per-tool options to start. */
          const named = item.server.requestScoped ? [] : (item.server.tools ?? []);
          applyDeferDefault(named.map((t) => t.tool_id).filter((id) => !current.includes(id)));
          break;
        }
        case 'mcp-remove': {
          if (item.kind !== 'mcp') break;
          const toolIds = new Set((item.server.tools ?? []).map((t) => t.tool_id));
          const allServerNames = mcpServerIds(catalog);
          const current = (getValues('tools') ?? []) as string[];
          setValue(
            'tools',
            current.filter((t) => !matchesMcpServer(t, item.id, allServerNames) && !toolIds.has(t)),
            { shouldDirty: true },
          );
          break;
        }
        default:
          break;
      }
    },
    [
      getValues,
      setValue,
      selectedIds,
      removeTool,
      catalog,
      fileCounts,
      agentsConfig?.capabilities,
      applyDeferDefault,
    ],
  );

  const handleCardClick = useCallback(
    (item: AgentItem) => {
      /** Actions have no simple enable toggle — clicking always opens the editor. */
      if (item.kind === 'action') {
        setDetailItem(item);
        return;
      }
      if (item.kind === 'builtin' && item.id === 'context') {
        setDetailItem(item);
        return;
      }
      const wasSelected = selectedIds.has(itemKey(item));
      /** Ready servers can resolve their tools with user credentials at runtime,
       * even when the instance catalog is empty. Unready servers still need setup;
       * a selected toolless server must remain removable. */
      if (
        item.kind === 'mcp' &&
        item.toolCount === 0 &&
        !wasSelected &&
        !(item.server.isReadyForAgent ?? item.server.isConnected)
      ) {
        setDetailItem(item);
        return;
      }
      if (!wasSelected && item.status === 'needs_setup') {
        setDetailItem(item);
        return;
      }
      handleToggle(item);
    },
    [handleToggle, selectedIds],
  );

  const handleConfigure = useCallback((item: AgentItem) => {
    setDetailItem(item);
  }, []);

  return (
    <OGDialog triggerRef={triggerRef} open={open} onOpenChange={onOpenChange}>
      <OGDialogContent
        onEscapeKeyDown={onEscapeKeyDown}
        showCloseButton={!workspace}
        fullScreenOnMobile={workspace}
        className="h-dvh max-h-dvh w-full max-w-full overflow-hidden p-4 md:h-[min(92dvh,48rem)] md:w-11/12 md:max-w-[66rem] md:px-5"
      >
        <OGDialogDescription className="sr-only">
          {localize('com_ui_tools_marketplace_description')}
        </OGDialogDescription>
        <div className="flex min-h-0 min-w-0 flex-col">
          <LibraryHeader
            title={localize('com_ui_tools_marketplace')}
            searchLabel={localize('com_ui_tools_marketplace_search')}
            searchRef={searchRef}
            search={search}
            onSearch={setSearch}
            create={<CreateTool onCreate={handleCreateNew} />}
          />
          <div className="mt-2 shrink-0">
            <MarketplaceSidebar
              activeView={view}
              mcpAllowed={mcpAllowed}
              activeKind={kind}
              onSelectView={setView}
              onSelectKind={setKind}
              counts={counts}
              totalCount={workspace ? undefined : catalog.length}
            />
          </div>
          <div ref={scroll} className="-mx-1 mt-2 min-h-0 flex-1 overflow-y-auto p-1">
            {failure && (
              <LoadError
                beside={catalog.length > 0}
                className="mb-3"
                title={localize(
                  catalogFailure ? 'com_ui_tools_load_error' : 'com_ui_favorites_load_error',
                )}
                failure={failure}
              />
            )}
            <MarketplaceCatalog
              key={JSON.stringify([search, view, kind])}
              items={filtered}
              statusFor={(item) =>
                item.kind === 'mcp'
                  ? getMcpStatus(
                      item.server,
                      getServerStatusIconProps(item.server.serverName),
                      localize,
                    )
                  : undefined
              }
              unavailable={
                view === 'marketplace' && (kind === 'all' || kind === 'tool') && !search.trim()
                  ? unavailable
                  : undefined
              }
              attached={tools}
              onRemoveMissing={(id, next) => {
                (next ?? searchRef.current)?.focus();
                removeTool(id);
              }}
              selectedIds={selectedIds}
              onToggle={handleCardClick}
              onConfigure={handleConfigure}
              view={view}
              favoriteKeys={favoriteKeys}
              onToggleFavorite={toggleFavorite}
              failed={!!failure}
              loading={loading}
              emptyKey={search.trim() ? localizeSearch : undefined}
              onClear={
                search || kind !== 'all' || view !== 'marketplace'
                  ? () => {
                      setSearch('');
                      setKind('all');
                      setView('marketplace');
                    }
                  : undefined
              }
            />
          </div>
        </div>
        <ItemDialog
          item={detailItem}
          triggerRef={detailItem?.id === NEW_ACTION_ID ? createRef : undefined}
          agentId={agentId}
          onClose={() => setDetailItem(null)}
        />
        <AddMcpServerDialog triggerRef={createRef} open={addMcpOpen} onOpenChange={setAddMcpOpen} />
      </OGDialogContent>
    </OGDialog>
  );
}
