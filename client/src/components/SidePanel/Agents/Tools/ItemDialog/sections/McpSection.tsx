import { useId, useState, useMemo, useEffect, useCallback } from 'react';
import { useFormContext, useWatch } from 'react-hook-form';
import {
  Clock,
  Code2,
  Captions,
  Zap,
  Search,
  Wrench,
  PlugZap,
  RefreshCw,
  KeyRound,
} from 'lucide-react';
import {
  Button,
  Spinner,
  Checkbox,
  Skeleton,
  Radio,
  FilterInput,
  OGDialogTitle,
  OGDialogDescription,
  TooltipAnchor,
} from '@librechat/client';
import {
  AgentCapabilities,
  PermissionTypes,
  Permissions,
  getToolApprovalConstraint,
  Constants,
  splitMCPToolKey,
  normalizeServerName,
  buildServerNameAliases,
  stripServerNamePrefix,
} from 'librechat-data-provider';
import type { MouseEvent } from 'react';
import type { McpItem } from '../../items/types';
import type { AgentForm } from '~/common';
import {
  useHasAccess,
  useAgentCapabilities,
  useGetAgentsConfig,
  useMCPServerManager,
  useMCPToolOptions,
} from '~/hooks';
import {
  isMcpServerMarker,
  matchesMcpServer,
  mcpAllToken,
  mcpServerToken,
} from '../../items/selectors';
import { isSignInFailure, mcpFailureKeys } from '~/hooks/MCP/errors';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useDeferDefault } from '~/hooks/Agents/useMCPToolOptions';
import MCPConfigDialog from '~/components/MCP/MCPConfigDialog';
import { Collapse, LoadError } from '~/components/ui';
import ApprovalOption from '../../../ApprovalOption';
import ServerIcon from '~/components/MCP/ServerIcon';
import Choices from '~/components/Secrets/Choices';
import { useAgentPanelContext } from '~/Providers';
import OptionToggle from '../../../OptionToggle';
import { getMcpStatus } from '../../items/auth';
import MCPToolItem from '../../../MCPToolItem';
import { CompactEmpty } from '../../List';
import Close from '../../../Page/Close';
import ServerMenu from '../ServerMenu';
import { useLocalize } from '~/hooks';
import Options from '../Options';
import { cn } from '~/utils';

const toolNameCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

function compareCodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

interface Props {
  item: McpItem;
  agentId: string;
  onClose: () => void;
}

export default function McpSection({ item, agentId, onClose }: Props) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const { control, getValues, setValue } = useFormContext<AgentForm>();
  const {
    availableMCPServers,
    loadError: directoryFailure,
    disconnectServer,
    getFailure,
    getOAuthUrl,
    getServerStatusIconProps,
    getConfigDialogProps,
    initializeServer,
    isConnectionDeferred,
    resetConnectionDeferred,
  } = useMCPServerManager({ observeToolAuthorization: true });
  const searchId = useId();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [oauthOpen, setOauthOpen] = useState(false);
  const [autoSelectFor, setAutoSelectFor] = useState<string>();
  const {
    mcpServersMap,
    availableMCPServersMap,
    mcpToolsLoading,
    mcpToolsPending,
    mcpToolsFailure,
    refreshMCPTools,
    knownTools,
  } = useAgentPanelContext();
  const { agentsConfig } = useGetAgentsConfig();
  const {
    codeEnabled,
    deferredToolsEnabled,
    programmaticToolsEnabled,
    backgroundToolsEnabled,
    toolIntentsEnabled,
    defaultDeferLoadingEnabled,
  } = useAgentCapabilities(agentsConfig?.capabilities, agentsConfig?.defaultDeferLoading);
  const applyDeferDefault = useDeferDefault(defaultDeferLoadingEnabled);
  const codeInterpreterSelected = useWatch({ control, name: AgentCapabilities.execute_code });
  const programmaticToolsAvailable =
    codeEnabled && programmaticToolsEnabled && codeInterpreterSelected === true;
  const {
    isToolDeferred,
    isToolProgrammatic,
    isToolBackground,
    isToolIntent,
    isToolProgrammaticOnly,
    toggleToolDefer,
    toggleToolProgrammatic,
    toggleToolBackground,
    toggleToolIntent,
    areAllToolsDeferred,
    areAllToolsProgrammatic,
    areAllToolsBackground,
    areAllToolsIntent,
    toggleDeferAll,
    toggleProgrammaticAll,
    toggleBackgroundAll,
    toggleIntentAll,
    setToolApprovalMode,
  } = useMCPToolOptions({ deferByDefault: defaultDeferLoadingEnabled });

  const serverName = item.server.serverName;
  const serverToken = mcpServerToken(serverName);
  const serverAllToken = mcpAllToken(serverName);
  /** Live server data — `item.server` is a snapshot from card click and goes stale once
   * the MCP query refetches (e.g., after a server connects), so read from the live map. */
  const liveServer = mcpServersMap.get(serverName) ?? item.server;
  const canUse = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.USE,
  });
  const unavailable =
    directoryFailure != null ||
    !canUse ||
    liveServer.isConfigured === false ||
    (availableMCPServersMap != null && !Object.hasOwn(availableMCPServersMap, serverName));
  const displayName = liveServer.metadata?.name?.trim() || item.name?.trim() || serverName;
  const remembered = knownTools?.(serverName);
  const stale = remembered === null;
  useEffect(() => {
    // When the definitions arrive last there may be no tools request left to join.
    if (stale && !unavailable && !mcpToolsFailure) void refreshMCPTools?.({ cancelRefetch: false });
  }, [stale, unavailable, refreshMCPTools, mcpToolsFailure]);
  const known = liveServer.tools?.length ? liveServer.tools : remembered;
  const catalog = stale ? undefined : known;
  /** Sorted by display name (case-insensitive, `tool2` before `tool10`) instead of the
   * arbitrary order the server's `tools/list` returned them in. */
  const tools = useMemo(
    () =>
      [...(catalog ?? [])].sort(
        (a, b) =>
          toolNameCollator.compare(a.metadata?.name ?? '', b.metadata?.name ?? '') ||
          compareCodeUnits(a.tool_id, b.tool_id),
      ),
    [catalog],
  );
  const hasTools = tools.length > 0;

  /** Subscribe to the tools field so selection toggles re-render this section.
   * `getValues` is a non-reactive read and left the checkboxes visually stale. */
  const formTools = (useWatch({ control, name: 'tools' }) ?? []) as string[];
  /** Attached via the server-wide `mcp_all` wildcard when tools resolve at
   * chat-turn time rather than from the instance catalog. */
  const isWildcardAttached = formTools.includes(serverAllToken);

  /**
   * Maps a legacy raw-keyed form entry for THIS server to its current
   * (normalized) catalog id — an agent saved before tool keys embedded the
   * normalized server name would otherwise show its tools unchecked while the
   * runtime heal keeps them active, and per-tool updates could never replace
   * the legacy entry. Tokens and other servers' entries pass through.
   */
  const toNormalizedToolId = useCallback(
    (entry: string): string => {
      const normalizedName = normalizeServerName(serverName);
      if (
        normalizedName === serverName ||
        entry === serverToken ||
        entry === serverAllToken ||
        !entry.endsWith(`${Constants.mcp_delimiter}${serverName}`)
      ) {
        return entry;
      }
      /** Boundary-exact: this raw suffix could equally terminate a LONGER
       *  configured server name — resolve the entry once against every
       *  configured server (both spellings, longest match) and rewrite only
       *  when it truly belongs to THIS server, or the migration could
       *  reassign another server's persisted settings. */
      /** Include THIS server even when a stale catalog map omits it, so a
       *  missing entry doesn't misread as a collision. */
      const allServerNames = Array.from(new Set([...mcpServersMap.keys(), serverName]));
      const aliases = buildServerNameAliases(allServerNames);
      /** A SHADOWED server (its normalized slot claimed by another catalog
       *  name) keeps legacy keys raw — the runtime heal fails closed the
       *  same way; rewriting here would move this server's persisted
       *  options onto the winning server's key. */
      if (aliases.get(normalizedName) !== serverName) {
        return entry;
      }
      const [, parsed] = splitMCPToolKey(entry, [...allServerNames, ...aliases.keys()]);
      if (parsed == null || (aliases.get(parsed) ?? parsed) !== serverName) {
        return entry;
      }
      return `${entry.slice(0, entry.length - serverName.length)}${normalizedName}`;
    },
    [serverName, serverToken, serverAllToken, mcpServersMap],
  );

  /**
   * Second migration stage: catalog keys drop a redundant leading server-name
   * prefix, so a pre-strip persisted id would show its tool unchecked and a
   * per-tool toggle could silently drop it from the selection. The rewrite is
   * identity-verified — it only lands when the stripped catalog entry records
   * this exact raw name as its upstream tool — so a stale id for a removed
   * tool can never migrate onto a different sibling.
   */
  /** Constant-time lookups for the migration below — the form heal calls it
   *  per persisted key, so linear catalog scans go O(options × tools). */
  const toolsById = useMemo(() => new Map(tools.map((tool) => [tool.tool_id, tool])), [tools]);

  const toStrippedToolId = useCallback(
    (entry: string): string => {
      if (entry === serverToken || entry === serverAllToken || toolsById.has(entry)) {
        return entry;
      }
      const normalizedName = normalizeServerName(serverName);
      const [toolPart, parsed] = splitMCPToolKey(entry, [normalizedName]);
      if (parsed !== normalizedName) {
        return entry;
      }
      const strippedPart = stripServerNamePrefix(toolPart, normalizedName);
      if (strippedPart === toolPart) {
        return entry;
      }
      const strippedId = `${strippedPart}${Constants.mcp_delimiter}${normalizedName}`;
      const target = toolsById.get(strippedId);
      return target?.metadata.serverToolName === toolPart ? strippedId : entry;
    },
    [serverName, serverToken, serverAllToken, toolsById],
  );

  const toCurrentToolId = useCallback(
    (entry: string): string => toStrippedToolId(toNormalizedToolId(entry)),
    [toNormalizedToolId, toStrippedToolId],
  );

  const isServerSelection = useCallback(
    (token: string): boolean => {
      const allServerNames = Array.from(new Set([...mcpServersMap.keys(), serverName]));
      return (
        matchesMcpServer(token, serverName, allServerNames) || toolsById.has(toCurrentToolId(token))
      );
    },
    [mcpServersMap, serverName, toolsById, toCurrentToolId],
  );

  /** Whether the agent form already holds any tool choice for this server
   * (concrete id, legacy raw or pre-strip id, removed tool, or runtime
   * wildcard), judged from form entries rather than the loaded catalog so an
   * expired sign-in with an empty tool list still preserves the user's choice.
   * Server-only marker entries without tools do not count as a choice. */
  const hasServerToolChoice = useCallback(
    (entries: readonly string[]): boolean =>
      entries.some((token) => isServerSelection(token) && !isMcpServerMarker(token, serverName)),
    [isServerSelection, serverName],
  );

  /**
   * Migrates legacy raw-keyed `tool_options` for THIS server to the current
   * normalized ids the option toggles (defer / programmatic / background /
   * intent) read and write — otherwise a persisted option shows disabled
   * while the runtime heal keeps honoring it, and toggling the normalized
   * control leaves the raw entry behind. An existing normalized entry wins
   * over the legacy one on collision. Form state only; the user's next real
   * edit persists it.
   */
  const formToolOptions = useWatch({ control, name: 'tool_options' });
  const approvalsEnabled = agentsConfig?.toolApproval?.agentModes === true;
  useEffect(() => {
    if (unavailable || stale || !formToolOptions || (hasTools && !liveServer.tools?.length)) {
      return;
    }
    const entries = Object.entries(formToolOptions);
    if (!entries.some(([key]) => toCurrentToolId(key) !== key)) {
      return;
    }
    const migrated: typeof formToolOptions = {};
    for (const [key, options] of entries) {
      if (toCurrentToolId(key) === key) {
        migrated[key] = options;
      }
    }
    for (const [key, options] of entries) {
      const target = toCurrentToolId(key);
      if (target === key) {
        continue;
      }
      migrated[target] = { ...options, ...migrated[target] };
    }
    setValue('tool_options', migrated);
  }, [formToolOptions, toCurrentToolId, setValue, liveServer.tools, hasTools, unavailable, stale]);

  /** The `mcp_all` wildcard grants every server tool at runtime, so when the
   * server's tools ARE enumerable (e.g. it stopped being request-scoped), fold
   * the wildcard into the display as "all selected" — otherwise the dialog
   * would show unchecked boxes while runtime grants everything. Any selection
   * interaction then rewrites the form with concrete tool ids (the wildcard is
   * stripped by `updateFormTools`), converting the attachment on first touch. */
  const getSelectedTools = (): string[] => {
    if (isWildcardAttached) {
      return tools.map((t) => t.tool_id);
    }
    const formToolIds = new Set(formTools.map(toCurrentToolId));
    return tools.filter((t) => formToolIds.has(t.tool_id)).map((t) => t.tool_id);
  };

  /** Replace this server's tool selection while keeping the server attached: the
   * placeholder token is always rewritten, so deselect-all leaves the server
   * pinned with zero tools; only an explicit remove detaches it. The `mcp_all`
   * wildcard is also stripped unless explicitly re-passed in `next`, so a
   * per-tool selection always supersedes a stale wildcard (e.g. after a server
   * stops being request-scoped and its tools become enumerable). Legacy
   * raw-keyed and removed-tool entries count as this server's via boundary-safe
   * server matching, so a selection update REPLACES them instead of letting an
   * invisible stale tool survive every rewrite. */
  const updateFormTools = useCallback(
    (next: string[]) => {
      const current = (getValues('tools') ?? []) as string[];
      const otherTools = current.filter((tool) => !isServerSelection(tool));
      /** The wildcard already granted every tool, so converting it adds none. */
      if (!current.includes(serverAllToken)) {
        const attached = new Set(current.map(toCurrentToolId));
        applyDeferDefault(next.filter((toolId) => !attached.has(toolId)));
      }
      setValue('tools', [...otherTools, serverToken, ...next], { shouldDirty: true });
    },
    [
      getValues,
      isServerSelection,
      serverToken,
      serverAllToken,
      toCurrentToolId,
      applyDeferDefault,
      setValue,
    ],
  );

  /** Servers without a visible per-tool catalog attach through the runtime wildcard.
   * Clearing it detaches the server instead of leaving an unusable server-only pin. */
  const toggleRuntimeTools = useCallback(
    (checked: boolean) => {
      const current = (getValues('tools') ?? []) as string[];
      const otherTools = current.filter((tool) => !isServerSelection(tool));
      setValue('tools', checked ? [...otherTools, serverToken, serverAllToken] : otherTools, {
        shouldDirty: true,
      });
    },
    [getValues, isServerSelection, serverAllToken, serverToken, setValue],
  );

  const detach = () => {
    toggleRuntimeTools(false);
    if (formToolOptions) {
      const remaining = Object.entries(formToolOptions).filter(([id]) => !isServerSelection(id));
      setValue('tool_options', Object.fromEntries(remaining), { shouldDirty: true });
    }
    onClose();
  };

  const selected = new Set(getSelectedTools());
  const toggleToolSelect = (toolId: string) => {
    const next = new Set(selected);
    if (!next.delete(toolId)) next.add(toolId);
    updateFormTools([...next]);
  };
  const query = search.trim().toLowerCase();
  const customDefer = (id: string) =>
    (formToolOptions?.[id]?.defer_loading ?? defaultDeferLoadingEnabled) !==
    defaultDeferLoadingEnabled;
  const visible = tools.filter(({ tool_id, metadata }) => {
    if (filter === 'selected' && !selected.has(tool_id)) return false;
    if (
      filter === 'customized' &&
      !(
        (deferredToolsEnabled && customDefer(tool_id)) ||
        (programmaticToolsEnabled && isToolProgrammatic(tool_id)) ||
        (backgroundToolsEnabled && isToolBackground(tool_id)) ||
        (toolIntentsEnabled && isToolIntent(tool_id) && !isToolProgrammaticOnly(tool_id)) ||
        (approvalsEnabled && formToolOptions?.[tool_id]?.approval_mode != null)
      )
    )
      return false;
    return (
      !query ||
      metadata?.name?.toLowerCase().includes(query) ||
      metadata?.description?.toLowerCase().includes(query)
    );
  });
  const targets = visible.filter(({ tool_id }) => selected.has(tool_id));
  const allSelected = visible.length > 0 && targets.length === visible.length;
  const toggleAll = (checked: boolean) => {
    const next = new Set(selected);
    for (const { tool_id } of visible) {
      if (checked) next.add(tool_id);
      else next.delete(tool_id);
    }
    updateFormTools([...next]);
  };
  const options = {
    defer: deferredToolsEnabled,
    programmatic: programmaticToolsEnabled,
    background: backgroundToolsEnabled,
    intent: toolIntentsEnabled,
    approvals: approvalsEnabled,
  };
  const policy = agentsConfig?.toolApproval;
  const editable = targets.filter(({ tool_id }) => !getToolApprovalConstraint(policy, tool_id));
  const approvalModes = new Set(
    editable.map(({ tool_id }) => formToolOptions?.[tool_id]?.approval_mode),
  );
  const bulkApprovalMode = approvalModes.size > 1 ? 'mixed' : approvalModes.values().next().value;
  const allDeferred = areAllToolsDeferred(targets);
  const allProgrammatic = areAllToolsProgrammatic(targets);
  const programmaticBulkLabel = localize(
    allProgrammatic ? 'com_ui_mcp_unprogrammatic_all' : 'com_ui_mcp_programmatic_all',
  );
  const programmaticBulkTooltip =
    programmaticToolsAvailable || allProgrammatic
      ? programmaticBulkLabel
      : localize('com_ui_mcp_programmatic_requires_code');
  const allBackground = areAllToolsBackground(targets);
  /** Programmatic-only tools can never carry an intent label (the backend's
   *  `canInjectIntentParam` skips non-direct tools), so both the bulk toggle
   *  and its all-state only consider tools the label can actually reach. */
  const intentEligibleTools = targets.filter((tool) => !isToolProgrammaticOnly(tool.tool_id));
  const allIntent = areAllToolsIntent(intentEligibleTools);
  const statusIconProps = getServerStatusIconProps(serverName);
  const configDialogProps = getConfigDialogProps();
  const connectionState = statusIconProps?.serverStatus?.connectionState;
  const presentation = statusIconProps?.view?.state ?? connectionState;
  const isInitializing = statusIconProps?.isInitializing ?? false;
  const status = getMcpStatus(liveServer, statusIconProps, localize);
  const definition = availableMCPServers?.find((entry) => entry.serverName === serverName);
  /** A connected server's tools arrive with the (cold-cache) MCP tools fetch, and
   * the server is also briefly toolless while initializing — show a skeleton in
   * both cases instead of a misleading "no tools" message. */
  const loadFailure = mcpToolsFailure;
  const toolsLoading =
    !hasTools &&
    !loadFailure &&
    (mcpToolsLoading || stale || isInitializing || presentation === 'connecting');
  const isConnected =
    presentation === 'connected' ||
    presentation === 'succeeded' ||
    presentation === 'authorized' ||
    (presentation == null && liveServer.isConnected === true);
  const isReadyForAgent =
    statusIconProps?.view?.canUse ?? liveServer.isReadyForAgent ?? isConnected;
  const isBusy = isInitializing || presentation === 'connecting';
  const configure = statusIconProps?.hasCustomUserVars === true;
  const reconnect =
    isReadyForAgent ||
    (presentation === 'needs_authorization' && statusIconProps?.serverStatus?.signInEnded);
  const canCancel = statusIconProps?.canCancel === true;

  const failure = getFailure(serverName);
  const canDisconnect =
    isConnected || statusIconProps?.serverStatus?.authorizationState === 'authorized';
  if (oauthOpen && isReadyForAgent && !isSignInFailure(failure)) setOauthOpen(false);

  /** Connecting from this dialog implies the user wants the server's tools
   * only when the agent has no tool choice for this server yet: once the
   * connection settles and the tools arrive (query refetch for direct connects,
   * polling for OAuth), select them all; an existing choice stays untouched.
   *
   * A ready server can still have an empty instance catalog when discovery needs
   * user credentials or chat fields. Attach its runtime wildcard once loading
   * settles. Deferred init also covers connects behind the customUserVars dialog. */
  const initConnectionDeferred = isConnectionDeferred(serverName);
  const runtimeToolsAvailable =
    !stale && !loadFailure && !hasTools && !toolsLoading && (isWildcardAttached || isReadyForAgent);
  const runtimeToolsMessage = isWildcardAttached
    ? 'com_ui_tools_mcp_runtime_tools'
    : 'com_ui_tools_mcp_runtime_tools_available';
  useEffect(() => {
    if (autoSelectFor == null) {
      return;
    }
    // The catalog can be empty until sign-in finishes. The draft still owns its choices.
    if (autoSelectFor !== agentId || unavailable || hasServerToolChoice(getValues('tools') ?? [])) {
      setAutoSelectFor(undefined);
      return;
    }
    // A cached catalog can stay visible during the post-connect refresh.
    if (stale || isBusy || mcpToolsPending || mcpToolsLoading || mcpToolsFailure) return;
    if (!liveServer.tools?.length && (initConnectionDeferred || isReadyForAgent)) {
      setAutoSelectFor(undefined);
      if (!isWildcardAttached) {
        toggleRuntimeTools(true);
      }
      return;
    }
    if (!isReadyForAgent || !liveServer.tools?.length) {
      return;
    }
    setAutoSelectFor(undefined);
    updateFormTools(tools.map((t) => t.tool_id));
  }, [
    agentId,
    autoSelectFor,
    getValues,
    hasServerToolChoice,
    initConnectionDeferred,
    unavailable,
    stale,
    isBusy,
    mcpToolsPending,
    mcpToolsLoading,
    mcpToolsFailure,
    isReadyForAgent,
    liveServer.tools,
    tools,
    updateFormTools,
    toggleRuntimeTools,
    isWildcardAttached,
  ]);

  /** Connect inline from this first dialog. Servers with custom user variables are
   * routed to the config dialog (which sets the vars and initializes); others
   * connect directly. `autoOpenOAuth=false` shows the link in the server's dialog
   * (continue / copy / QR) instead of the browser silently opening a tab. */
  const handleConnect = async (e: MouseEvent) => {
    setOauthOpen(false);
    setAutoSelectFor(!isReadyForAgent && !hasServerToolChoice(formTools) ? agentId : undefined);
    if (statusIconProps != null && configure && !isReadyForAgent && !canCancel) {
      /** A stale deferred flag from an earlier attempt must not fire the
       * auto-attach effect while the config dialog is open — only this
       * attempt's outcome (recorded on save → initialize) counts. The direct
       * path below needs no reset: initializeServer clears it up front. */
      resetConnectionDeferred(serverName);
      statusIconProps.onConfigClick(e);
      return;
    }
    try {
      const res = await initializeServer(serverName, false);
      if (res == null || !res.success) {
        setAutoSelectFor(undefined);
        return;
      }
      if (res.oauthRequired && res.oauthUrl) {
        setOauthOpen(true);
      }
    } catch {
      setAutoSelectFor(undefined);
    }
  };

  const handleCancel = (e: MouseEvent) => {
    setAutoSelectFor(undefined);
    setOauthOpen(false);
    statusIconProps?.onCancel(e);
  };

  const connectLabel = localize(reconnect ? 'com_nav_mcp_reconnect' : 'com_nav_mcp_connect');
  const action = canCancel ? localize('com_ui_cancel') : connectLabel;
  const busy = isBusy && !canCancel;
  const showConfigure = configure && isReadyForAgent;
  const showConnect =
    !isReadyForAgent || (!liveServer.requestScoped && !statusIconProps?.view?.requestScoped);
  const attention =
    statusIconProps?.serverStatus?.signInEnded ||
    canCancel ||
    presentation === 'error' ||
    presentation === 'failed';
  if (unavailable) {
    return (
      <div className="@container">
        <div className="-mx-4 flex flex-col items-start gap-3 px-1 @[22rem]:-mx-1">
          <div className="flex w-full items-start justify-between gap-2">
            <OGDialogTitle className="text-base font-semibold wrap-anywhere">
              {displayName}
            </OGDialogTitle>
            {workspace && <Close />}
          </div>
          {directoryFailure ? (
            <LoadError
              beside
              title={localize('com_ui_tools_load_error')}
              failure={directoryFailure}
              className="w-full"
            />
          ) : (
            <OGDialogDescription>{localize('com_ui_unavailable_description')}</OGDialogDescription>
          )}
          {!directoryFailure && formTools.some(isServerSelection) && (
            <Button type="button" variant="outline" onClick={detach}>
              {localize('com_ui_remove')}
            </Button>
          )}
        </div>
      </div>
    );
  }
  return (
    <div className="@container flex min-h-0 min-w-0 flex-col gap-3">
      <div
        className={cn(
          '-m-1 flex max-h-[35dvh] shrink-0 flex-wrap items-center gap-2 overflow-y-auto p-1',
          workspace
            ? '-mx-4 grid grid-cols-[minmax(0,1fr)_auto] @[22rem]:-mx-1 @[39rem]:flex'
            : '@[39rem]:pe-9',
        )}
      >
        <div
          className={cn(
            'flex min-w-0 basis-full items-center gap-3 @[39rem]:flex-1',
            !workspace && 'pe-8 @[39rem]:pe-0',
          )}
        >
          <span className="relative shrink-0">
            <ServerIcon src={liveServer.metadata?.icon || definition?.config?.iconPath} />
            <TooltipAnchor
              description={status.label}
              tabIndex={-1}
              render={
                <span
                  aria-hidden="true"
                  className={cn(
                    'border-surface-dialog absolute end-0 bottom-0 size-3.5 rounded-full border-2',
                    status.tone,
                  )}
                />
              }
            />
          </span>
          <div className="min-w-0">
            <OGDialogTitle
              title={workspace ? displayName : undefined}
              className={cn(
                'text-base font-semibold wrap-anywhere',
                workspace ? 'line-clamp-2' : 'max-h-[12dvh] overflow-y-auto',
              )}
            >
              {displayName}
            </OGDialogTitle>
            <OGDialogDescription className={attention ? undefined : 'sr-only'}>
              <span role="status">{status.label}</span>
            </OGDialogDescription>
          </div>
        </div>
        <div
          className={
            workspace
              ? 'col-span-2 flex flex-wrap items-center gap-2 empty:hidden @[39rem]:contents'
              : 'contents'
          }
        >
          {canCancel && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={(event) => {
                if (getOAuthUrl(serverName)) setOauthOpen(true);
                else void handleConnect(event);
              }}
            >
              {localize('com_ui_mcp_show_link')}
            </Button>
          )}
          {showConnect && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={canCancel ? handleCancel : handleConnect}
            >
              {busy ? (
                <Spinner className="size-4" />
              ) : (
                !canCancel &&
                (reconnect ? (
                  <RefreshCw className="size-4" aria-hidden="true" />
                ) : (
                  <PlugZap className="size-4" aria-hidden="true" />
                ))
              )}
              {action}
            </Button>
          )}
          {showConfigure && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isBusy}
              onClick={statusIconProps.onConfigClick}
            >
              <KeyRound className="size-4" aria-hidden="true" />
              {localize('com_ui_configure')}
            </Button>
          )}
          <ServerMenu
            server={liveServer}
            definition={definition}
            connected={canDisconnect}
            onDelete={detach}
            onRevoke={
              statusIconProps?.serverStatus?.requiresOAuth &&
              (canDisconnect || statusIconProps.serverStatus.signInEnded) &&
              !isBusy
                ? () => void disconnectServer(serverName, canDisconnect ? 'disconnect' : 'remove')
                : undefined
            }
          />
        </div>
        {workspace && (
          <div className="col-start-2 row-start-1 ms-auto flex self-start @[39rem]:self-center">
            <Close />
          </div>
        )}
      </div>
      <div
        data-options=""
        className={cn(
          '-mx-4 flex min-h-0 min-w-0 flex-col overflow-y-auto px-1 @[22rem]:-mx-1 [&>*]:shrink-0',
          workspace ? 'gap-3' : 'gap-2',
        )}
      >
        {failure && isSignInFailure(failure) && !isBusy && !canCancel && (
          <p role="status" className="text-sm">
            {localize(mcpFailureKeys[failure], { 0: displayName })}
          </p>
        )}
        {liveServer.metadata?.description?.trim() && (
          <p className="text-text-secondary max-h-40 overflow-y-auto text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap">
            {liveServer.metadata?.description}
          </p>
        )}

        <Choices agentId={agentId} toolKey={`${Constants.mcp_prefix}${serverName}`} />

        {loadFailure && (
          <LoadError beside title={localize('com_ui_tools_load_error')} failure={loadFailure} />
        )}
        {hasTools && (
          <>
            <div className="flex flex-col gap-2 @[39rem]:flex-row">
              <FilterInput
                inputId={searchId}
                label={localize('com_ui_tools_marketplace_search')}
                surface="dialog"
                className="h-9"
                containerClassName="min-w-0 flex-1"
                value={search}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') setSearch('');
                }}
                onChange={(event) => setSearch(event.target.value)}
              />
              <div className="border-border-control flex max-w-full self-start rounded-lg border">
                <Radio
                  aria-label={localize('com_ui_tools')}
                  className="min-h-[2.125rem]"
                  size="sm"
                  wrap
                  options={[
                    { value: 'all', label: localize('com_ui_all_proper') },
                    { value: 'selected', label: localize('com_ui_mcp_selected') },
                    { value: 'customized', label: localize('com_ui_mcp_customized') },
                  ]}
                  value={filter}
                  onChange={setFilter}
                />
              </div>
            </div>
            <Options {...options} />
          </>
        )}
        {visible.length > 0 && (
          <div className="bg-surface-secondary flex flex-col gap-1 rounded-lg py-2 pe-1 @[39rem]:flex-row @[39rem]:items-center @[39rem]:justify-between @[39rem]:pe-9">
            <label className="text-text-secondary flex cursor-pointer items-center gap-2.5 px-2 text-sm font-medium">
              <Checkbox
                checked={allSelected || (targets.length ? 'indeterminate' : false)}
                onCheckedChange={(checked) => toggleAll(checked === true)}
                aria-label={localize(
                  allSelected ? 'com_ui_tools_mcp_deselect_all' : 'com_ui_tools_mcp_select_all',
                )}
              />
              {localize(
                allSelected ? 'com_ui_tools_mcp_deselect_all' : 'com_ui_tools_mcp_select_all',
              )}
            </label>
            <div className="grid auto-cols-fr grid-flow-col grid-cols-(--option-columns) place-items-center gap-x-0.5">
              {deferredToolsEnabled && (
                <OptionToggle
                  icon={Clock}
                  size="md"
                  disabled={!targets.length}
                  pressed={allDeferred}
                  label={localize(allDeferred ? 'com_ui_mcp_undefer_all' : 'com_ui_mcp_defer_all')}
                  activeClass="border-series-4 text-series-4 hover:text-series-4"
                  onToggle={() => toggleDeferAll(targets)}
                />
              )}
              {programmaticToolsEnabled && (
                <OptionToggle
                  icon={Code2}
                  size="md"
                  pressed={allProgrammatic}
                  label={programmaticBulkLabel}
                  activeClass="border-series-6 text-series-6 hover:text-series-6"
                  tooltip={programmaticBulkTooltip}
                  disabled={!targets.length || (!programmaticToolsAvailable && !allProgrammatic)}
                  onToggle={() => toggleProgrammaticAll(targets)}
                />
              )}
              {backgroundToolsEnabled && (
                <OptionToggle
                  icon={Zap}
                  size="md"
                  disabled={!targets.length}
                  pressed={allBackground}
                  label={localize(
                    allBackground ? 'com_ui_mcp_unbackground_all' : 'com_ui_mcp_background_all',
                  )}
                  activeClass="border-series-1 text-series-1 hover:text-series-1"
                  onToggle={() => toggleBackgroundAll(targets)}
                />
              )}
              {toolIntentsEnabled && (
                <OptionToggle
                  icon={Captions}
                  size="md"
                  pressed={allIntent}
                  disabled={intentEligibleTools.length === 0}
                  label={localize(allIntent ? 'com_ui_mcp_unintent_all' : 'com_ui_mcp_intent_all')}
                  activeClass="border-series-3 text-series-3 hover:text-series-3"
                  onToggle={() => toggleIntentAll(intentEligibleTools)}
                />
              )}
              <ApprovalOption
                bulk={true}
                mode={bulkApprovalMode}
                disabled={!approvalsEnabled}
                inactive={!editable.length}
                onChange={(mode) =>
                  setToolApprovalMode(
                    editable.map((tool) => tool.tool_id),
                    mode,
                  )
                }
              />
            </div>
          </div>
        )}
        {approvalsEnabled && editable.length < targets.length && (
          <p className="text-text-secondary text-xs">{localize('com_ui_mcp_admin_rules')}</p>
        )}
        <div hidden={loadFailure != null && !hasTools}>
          {hasTools && !visible.length && (
            <CompactEmpty icon={Search} title={localize('com_ui_no_results_found')} />
          )}
          <Collapse open={visible.length > 0}>
            <div className="max-h-[9.5rem] overflow-y-auto @[39rem]:max-h-48">
              {visible.map((tool) => (
                <MCPToolItem
                  key={tool.tool_id}
                  tool={tool}
                  approvalAgentId={getValues('id')}
                  approvalConstraint={getToolApprovalConstraint(
                    agentsConfig?.toolApproval,
                    tool.tool_id,
                  )}
                  approvalMode={formToolOptions?.[tool.tool_id]?.approval_mode}
                  approvalsEnabled={approvalsEnabled}
                  onApprovalModeChange={(mode) => setToolApprovalMode([tool.tool_id], mode)}
                  isSelected={selected.has(tool.tool_id)}
                  customDefer={customDefer(tool.tool_id)}
                  isDeferred={deferredToolsEnabled && isToolDeferred(tool.tool_id)}
                  isProgrammatic={programmaticToolsEnabled && isToolProgrammatic(tool.tool_id)}
                  isBackground={backgroundToolsEnabled && isToolBackground(tool.tool_id)}
                  isIntent={
                    toolIntentsEnabled &&
                    isToolIntent(tool.tool_id) &&
                    !isToolProgrammaticOnly(tool.tool_id)
                  }
                  intentDisabled={isToolProgrammaticOnly(tool.tool_id)}
                  deferredToolsEnabled={deferredToolsEnabled}
                  programmaticToolsEnabled={programmaticToolsEnabled}
                  programmaticToolsAvailable={programmaticToolsAvailable}
                  backgroundToolsEnabled={backgroundToolsEnabled}
                  toolIntentsEnabled={toolIntentsEnabled}
                  onToggleSelect={() => toggleToolSelect(tool.tool_id)}
                  onToggleDefer={() => toggleToolDefer(tool.tool_id, !selected.has(tool.tool_id))}
                  onToggleProgrammatic={() => toggleToolProgrammatic(tool.tool_id)}
                  onToggleBackground={() => toggleToolBackground(tool.tool_id)}
                  onToggleIntent={() => toggleToolIntent(tool.tool_id)}
                />
              ))}
            </div>
          </Collapse>
          <Collapse open={!hasTools && toolsLoading}>
            <div className="flex flex-col gap-1" aria-busy="true" aria-live="polite">
              <div className="flex items-center gap-2.5 rounded-lg px-2 py-2">
                <Skeleton className="size-4 shrink-0 rounded" />
                <Skeleton className="h-4 w-3/5 rounded" />
              </div>
              <div className="flex items-center gap-2.5 rounded-lg px-2 py-2">
                <Skeleton className="size-4 shrink-0 rounded" />
                <Skeleton className="h-4 w-1/2 rounded" />
              </div>
              <div className="flex items-center gap-2.5 rounded-lg px-2 py-2">
                <Skeleton className="size-4 shrink-0 rounded" />
                <Skeleton className="h-4 w-2/5 rounded" />
              </div>
            </div>
          </Collapse>
          {runtimeToolsAvailable ? (
            <label className="text-text-secondary flex cursor-pointer items-center gap-2.5 px-2 py-2 text-sm">
              <Checkbox
                checked={isWildcardAttached}
                onCheckedChange={(checked) => toggleRuntimeTools(checked === true)}
                aria-label={localize('com_ui_tools_mcp_include_runtime')}
              />
              {localize(runtimeToolsMessage)}
            </label>
          ) : (
            !hasTools &&
            !loadFailure &&
            !toolsLoading && (
              <CompactEmpty icon={Wrench} title={localize('com_ui_tools_mcp_no_tools')} />
            )
          )}
        </div>
        {hasTools && <Options {...options} summary />}
      </div>

      {configDialogProps && (
        <MCPConfigDialog
          {...configDialogProps}
          onCancel={() => setAutoSelectFor(undefined)}
          onOpenChange={(open) => {
            if (!open && !isBusy && !isReadyForAgent) setAutoSelectFor(undefined);
            configDialogProps.onOpenChange(open);
          }}
        />
      )}
      <MCPConfigDialog
        serverName={serverName}
        isOpen={oauthOpen}
        onOpenChange={setOauthOpen}
        onCancel={() => {
          setAutoSelectFor(undefined);
          setOauthOpen(false);
        }}
      />
    </div>
  );
}
