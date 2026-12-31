import { useId, useRef, useState, useMemo, useEffect, useCallback } from 'react';
import { Wrench, Plus } from 'lucide-react';
import { useFormContext, useWatch } from 'react-hook-form';
import {
  EmptyState,
  InfoHoverCard,
  OGDialog,
  OGDialogTemplate,
  useToastContext,
} from '@librechat/client';
import {
  Constants,
  PermissionTypes,
  Permissions,
  SkillsScope,
  AgentCapabilities,
  resolveAgentSkillsScope,
  removeCodeExecutionCaller,
} from 'librechat-data-provider';
import type { TPlugin } from 'librechat-data-provider';
import type { CapabilityFileCounts } from './items/capabilities';
import type { AgentItem, BuiltinItem } from './items/types';
import type { SecretLine } from '~/components/Secrets/line';
import type { LoadFailure } from '~/hooks/useLoadFailure';
import type { AgentForm } from '~/common';
import {
  useAgentFileEntries,
  useAgentItems,
  useResolvedSkills,
  useUninstallToolCredentials,
} from './hooks';
import {
  useAgentSecretsQuery,
  useDeleteAgentAction,
  useSkillsInfiniteQuery,
} from '~/data-provider';
import { setSubagentsEnabled, removeHandoffs } from './items/orchestration';
import { allowsSecrets, isStoredAgent } from '~/components/Secrets/shown';
import { AddButton, RowHead } from '~/components/Workspace/Page/Section';
import { useLocalize, useHasAccess, useMCPServerManager } from '~/hooks';
import { compareMCPServerNames } from '~/components/MCP/mcpServerUtils';
import { useWorkspace } from '~/components/Workspace/presentation';
import { requiresFileManagerRemoval } from './items/capabilities';
import { getMemoryChoice, getMemoryLabel } from './items/memory';
import { useRemoveMCPTool, useVisibleTools } from '~/hooks/MCP';
import ToolsMarketplaceDialog from './ToolsMarketplaceDialog';
import { findUnavailableToolIds } from './items/unavailable';
import { KIND_ORDER, mcpAllToken } from './items/selectors';
import { useSecretLine } from '~/components/Secrets/line';
import { computeToggleAction } from './items/mutations';
import { useAgentPanelContext } from '~/Providers';
import { Panel, isEphemeralAgent } from '~/common';
import ItemDialog from './ItemDialog/ItemDialog';
import Secrets from '~/components/Secrets/Entry';
import { getMcpStatus } from './items/auth';
import { LoadError } from '~/components/ui';
import SkillsSection from './SkillsSection';
import SkillsDialog from './SkillsDialog';
import ToolRow from './ToolRow';
import { cn } from '~/utils';
import List from './List';

interface Props {
  agentId: string;
}

const isMemoryItem = (item: AgentItem): item is BuiltinItem =>
  item.kind === 'builtin' && item.id === AgentCapabilities.memory;

export default function ToolsSection({ agentId }: Props) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const { showToast } = useToastContext();
  const opener = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [dialogItem, setDialogItem] = useState<AgentItem | null>(null);
  const [pendingActionRemoval, setPendingActionRemoval] = useState<string | null>(null);
  const [pendingMcpRemoval, setPendingMcpRemoval] = useState<string | null>(null);

  const { control, getValues, setValue } = useFormContext<AgentForm>();
  const {
    activePanel,
    agentsConfig,
    regularTools,
    mcpServersMap,
    catalogFailure,
    mcpToolsFailure,
  } = useAgentPanelContext();
  const isStored = isStoredAgent(agentId);
  const mayUseSecrets = allowsSecrets(agentsConfig);
  const { data: secretsData } = useAgentSecretsQuery(agentId, isStored && agentsConfig != null);
  /** Where the operator turned secrets off, the way to those saved before stays, to remove them. */
  const showsSecrets = isStored && (mayUseSecrets || (secretsData?.secrets.length ?? 0) > 0);
  const codingSecrets = mayUseSecrets
    ? (secretsData?.secrets.filter(({ uses }) => uses.coding).length ?? 0)
    : 0;
  const secretLine = useSecretLine(secretsData, !mayUseSecrets);
  const secretsOf = (item: AgentItem): SecretLine | undefined => {
    if (item.kind === 'mcp') {
      return secretLine(`${Constants.mcp_prefix}${item.server.serverName}`);
    }
    if (item.kind === 'builtin' && item.id === AgentCapabilities.execute_code) {
      return codingSecrets > 0
        ? { text: localize('com_ui_secret_count_used', { count: codingSecrets }) }
        : undefined;
    }
    return item.kind === 'tool' || item.kind === 'builtin' ? secretLine(item.id) : undefined;
  };
  /** The page of the secrets opens from the dialogs here, which would otherwise stay above it. */
  const isAway = activePanel === Panel.secrets;
  useEffect(() => {
    if (!isAway) return;
    setOpen(false);
    setDialogItem(null);
  }, [isAway]);
  const mcpServerNames = useMemo(() => Array.from(mcpServersMap?.keys() ?? []), [mcpServersMap]);
  const { removeTool: removeMCPTool } = useRemoveMCPTool({ serverNames: mcpServerNames });
  const deleteAgentAction = useDeleteAgentAction({
    onSuccess: () => {
      showToast({
        message: localize('com_ui_delete_action_success'),
        status: 'success',
      });
    },
    onError: () => {
      showToast({
        message: localize('com_ui_delete_action_error'),
        status: 'error',
      });
    },
  });

  const hasSkillsAccess = useHasAccess({
    permissionType: PermissionTypes.SKILLS,
    permission: Permissions.USE,
  });
  const skillsEnabled = useMemo(
    () => agentsConfig?.capabilities?.includes(AgentCapabilities.skills) ?? false,
    [agentsConfig],
  );
  const showSkills = hasSkillsAccess && skillsEnabled;
  /** The same infinite query the section and the picker use, so all three
   *  consumers share one cache entry and one request. A plain list query hits
   *  the same endpoint under a different key, which React Query cannot
   *  deduplicate: the first page would be fetched twice. Only the first page
   *  is needed here, and pagination stays driven by whoever opens a list. */
  const { data: skillsData } = useSkillsInfiniteQuery({ limit: 100 }, { enabled: showSkills });
  /** `undefined` until the first page lands: `useResolvedSkills` treats it as
   *  "not loaded yet" and skips its per-id fallback lookups. */
  const skillSummaries = useMemo(
    () => (skillsData ? skillsData.pages.flatMap((page) => page.skills) : undefined),
    [skillsData],
  );
  const skillsValue = useWatch({ control, name: 'skills' });
  const skillsEnabledValue = useWatch({ control, name: 'skills_enabled' });
  const skillsScopeValue = useWatch({ control, name: 'skills_scope' });
  /** Only Selected renders allowlist rows, so the per-id fallback lookups are
   *  worth issuing only there. An All-scoped agent keeps its previous picks,
   *  which would otherwise cost one request per retained id on every view. */
  const skillsMode = resolveAgentSkillsScope(skillsValue, skillsEnabledValue, skillsScopeValue);
  const resolvedSkills = useResolvedSkills(skillSummaries, skillsMode === SkillsScope.selected);

  const uninstallToolCredentials = useUninstallToolCredentials();

  const { catalog, selected, tools } = useAgentItems({
    agentId,
    skills: resolvedSkills,
    skillsPermission: showSkills,
  });

  const { knowledgeFiles, codeFiles } = useAgentFileEntries();
  const fileCounts: CapabilityFileCounts = useMemo(
    () => ({ knowledge_files: knowledgeFiles.length, code_files: codeFiles.length }),
    [knowledgeFiles, codeFiles],
  );

  const opensFileManagerOnRemove = useCallback(
    (item: AgentItem): boolean =>
      item.kind === 'builtin' && requiresFileManagerRemoval(item.id, fileCounts),
    [fileCounts],
  );

  const handleQuickRemove = useCallback(
    (item: AgentItem) => {
      if (opensFileManagerOnRemove(item)) {
        setDialogItem(item);
        return;
      }
      const patch = computeToggleAction(item, { selected: true });
      switch (patch.type) {
        case 'configure':
          setDialogItem(item);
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
          break;
        case 'tool-remove': {
          const current = (getValues('tools') ?? []) as string[];
          setValue(
            'tools',
            current.filter((t) => t !== patch.id),
            { shouldDirty: true },
          );
          uninstallToolCredentials(patch.id);
          break;
        }
        case 'skill-remove': {
          /** The mode is explicit, so emptying the allowlist stays in
           *  `selected` rather than silently disabling skills. */
          const current = (getValues('skills') ?? []) as string[];
          setValue(
            'skills',
            current.filter((s) => s !== patch.id),
            { shouldDirty: true },
          );
          break;
        }
        case 'mcp-remove':
          setPendingMcpRemoval(patch.serverName);
          break;
        case 'action-remove':
          setPendingActionRemoval(patch.actionId);
          break;
        default:
          break;
      }
    },
    [
      getValues,
      setValue,
      uninstallToolCredentials,
      opensFileManagerOnRemove,
      agentsConfig?.capabilities,
    ],
  );

  const confirmMcpRemoval = useCallback(() => {
    if (pendingMcpRemoval == null) {
      return;
    }
    removeMCPTool(pendingMcpRemoval);
    setPendingMcpRemoval(null);
  }, [pendingMcpRemoval, removeMCPTool]);

  const confirmActionRemoval = useCallback(() => {
    if (pendingActionRemoval == null) {
      return;
    }
    if (isEphemeralAgent(agentId)) {
      showToast({
        message: localize('com_agents_no_agent_id_error'),
        status: 'error',
      });
      setPendingActionRemoval(null);
      return;
    }
    deleteAgentAction.mutate({ action_id: pendingActionRemoval, agent_id: agentId });
    setPendingActionRemoval(null);
  }, [pendingActionRemoval, agentId, deleteAgentAction, showToast, localize]);

  const { mcpServerNames: attachedMcpServers } = useVisibleTools(
    tools,
    regularTools ?? undefined,
    mcpServersMap ?? new Map(),
  );

  /** The attachable catalog omits consume-only servers, but their persisted
   * tools still run through shared agents. Show every attached server absent
   * from the selected catalog, retaining live metadata when available. */
  const unlistedMcpItems = useMemo<AgentItem[]>(() => {
    const listed = new Set(selected.filter((item) => item.kind === 'mcp').map((item) => item.id));
    return attachedMcpServers
      .filter((name) => !listed.has(name))
      .map((name) => {
        const server = mcpServersMap?.get(name);
        return {
          kind: 'mcp',
          id: name,
          name: server?.metadata?.name || name,
          description: server?.metadata?.description ?? '',
          iconKey: 'mcp',
          status: server?.isConfigured ? undefined : 'needs_setup',
          toolCount: 0,
          server: server ?? {
            serverName: name,
            tools: [],
            isConfigured: false,
            isConnected: false,
            metadata: { name, pluginKey: name, description: '' } as TPlugin,
          },
        };
      });
  }, [attachedMcpServers, mcpServersMap, selected]);

  const unlistedToolItems = useMemo<AgentItem[]>(() => {
    if (regularTools == null || catalogFailure != null) {
      return [];
    }
    const unavailableIds = findUnavailableToolIds({
      tools,
      catalog,
      mcpServersMap,
      capabilities: agentsConfig?.capabilities,
    });
    let pluginIndex = 0;
    return unavailableIds.map((id) => {
      const isAskUser = id === 'ask_user_question';
      const name = isAskUser
        ? localize('com_ui_ask_user')
        : localize('com_ui_tools_unavailable', { number: ++pluginIndex });
      return {
        kind: 'tool',
        id,
        name,
        description: isAskUser ? localize('com_ui_tools_unavailable_status') : '',
        iconKey: isAskUser ? 'ask_user_question' : 'tool',
        status: 'needs_setup',
        unavailable: true,
        plugin: { name, pluginKey: id, description: '' } as TPlugin,
      };
    });
  }, [regularTools, catalogFailure, tools, catalog, mcpServersMap, agentsConfig, localize]);

  const memoryTool = useWatch({ control, name: 'memory' });
  const memoryAccess = useWatch({ control, name: 'memory_access' });
  /** Listed whatever the choice is: an agent without the memory tool can still read memories. */
  const listed = useMemo(() => {
    const memory = catalog.find(isMemoryItem);
    if (!memory) {
      return selected;
    }
    const choice = getMemoryChoice({ memory: memoryTool, memory_access: memoryAccess });
    const item: BuiltinItem = { ...memory, detail: getMemoryLabel(choice) };
    return [...selected.filter((entry) => !isMemoryItem(entry)), item];
  }, [catalog, selected, memoryTool, memoryAccess]);

  /** MCP rows show how many of the server's tools are enabled for this agent, not
   * the total the server exposes, so the count reflects what the agent can use. */
  const toolItems = useMemo(() => {
    const enabled = new Set(tools);
    const sortsServers = unlistedMcpItems.length > 0;
    const combined = [...listed, ...unlistedMcpItems, ...unlistedToolItems].sort((a, b) => {
      if (workspace && (isMemoryItem(a) || isMemoryItem(b))) {
        return Number(isMemoryItem(a)) - Number(isMemoryItem(b));
      }
      const kindDiff = KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind);
      if (kindDiff !== 0) {
        return kindDiff;
      }
      if (sortsServers && a.kind === 'mcp' && b.kind === 'mcp') {
        return compareMCPServerNames(a.name, a.id, b.name, b.id);
      }
      return 0;
    });
    return combined
      .filter((item) => item.kind !== 'skill')
      .map((item) =>
        item.kind === 'mcp'
          ? {
              ...item,
              toolCount: enabled.has(mcpAllToken(item.id))
                ? (item.server.tools ?? []).length
                : (item.server.tools ?? []).filter((t) => enabled.has(t.tool_id)).length,
            }
          : item,
      );
  }, [listed, unlistedMcpItems, unlistedToolItems, tools, workspace]);
  const skillItems = useMemo(() => selected.filter((item) => item.kind === 'skill'), [selected]);

  const toolsSection = (
    <SelectedSection
      title={localize('com_ui_tools_section_title')}
      addLabel={localize('com_ui_add_tools')}
      emptyLabel={localize('com_ui_tools_empty')}
      emptyHint={localize('com_ui_tools_empty_hint')}
      items={toolItems}
      failure={tools.length > 0 ? catalogFailure : mcpToolsFailure}
      onAdd={(event) => {
        opener.current = event.currentTarget;
        setOpen(true);
      }}
      onInfo={setDialogItem}
      onRemove={handleQuickRemove}
      secretsOf={secretsOf}
      resetKey={agentId}
    />
  );

  const secretsEntry = showsSecrets && (
    <Secrets secrets={secretsData?.secrets} isOff={!mayUseSecrets} />
  );

  const skillsSection = showSkills && (
    <SkillsSection
      items={skillItems}
      onAdd={(event) => {
        opener.current = event.currentTarget;
        setSkillsOpen(true);
      }}
      onInfo={setDialogItem}
      onRemove={handleQuickRemove}
      resetKey={agentId}
    />
  );

  return (
    <>
      {workspace ? (
        <div className="@container flex w-full min-w-0 flex-col gap-2">
          <div
            data-agent-libraries={showSkills ? '' : undefined}
            className={cn(
              'grid grid-cols-1 items-start gap-2',
              showSkills && '@[34rem]:grid-cols-2 @[34rem]:gap-x-8',
            )}
          >
            <div className="min-w-0">{toolsSection}</div>
            {skillsSection && <div className="min-w-0">{skillsSection}</div>}
          </div>
          {secretsEntry}
        </div>
      ) : (
        <>
          {toolsSection}
          {secretsEntry}
          {skillsSection}
        </>
      )}
      {open && (
        <ToolsMarketplaceDialog
          triggerRef={opener}
          open={open}
          onOpenChange={setOpen}
          agentId={agentId}
        />
      )}
      {skillsOpen && (
        <SkillsDialog
          triggerRef={opener}
          open={skillsOpen}
          onOpenChange={setSkillsOpen}
          agentId={agentId}
        />
      )}
      <ItemDialog item={dialogItem} agentId={agentId} onClose={() => setDialogItem(null)} />
      <OGDialog
        open={pendingActionRemoval != null}
        onOpenChange={(value) => {
          if (!value) {
            setPendingActionRemoval(null);
          }
        }}
      >
        <OGDialogTemplate
          showCloseButton={false}
          title={localize('com_ui_delete_action')}
          className="max-w-[28.125rem]"
          main={
            <p className="text-text-primary text-start text-sm font-medium">
              {localize('com_ui_delete_action_confirm')}
            </p>
          }
          selection={{
            selectHandler: confirmActionRemoval,
            selectClasses:
              'bg-surface-destructive hover:bg-surface-destructive-hover transition-colors duration-200 text-text-on-status',
            selectText: localize('com_ui_delete'),
          }}
        />
      </OGDialog>
      <OGDialog
        open={pendingMcpRemoval != null}
        onOpenChange={(value) => {
          if (!value) {
            setPendingMcpRemoval(null);
          }
        }}
      >
        <OGDialogTemplate
          showCloseButton={false}
          title={localize('com_ui_delete_tool')}
          className="max-w-[28.125rem]"
          main={
            <p className="text-text-primary text-start text-sm font-medium">
              {localize('com_ui_delete_tool_confirm')}
            </p>
          }
          selection={{
            selectHandler: confirmMcpRemoval,
            selectClasses:
              'bg-surface-destructive hover:bg-surface-destructive-hover transition-colors duration-200 text-text-on-status',
            selectText: localize('com_ui_delete'),
          }}
        />
      </OGDialog>
    </>
  );
}

interface SelectedSectionProps {
  title: string;
  addLabel: string;
  emptyLabel: string;
  emptyHint: string;
  items: AgentItem[];
  /** Set when some of the agent's tools could not be looked up, so the list may be short. */
  failure?: LoadFailure | null;
  onAdd: React.MouseEventHandler<HTMLButtonElement>;
  onInfo: (item: AgentItem) => void;
  onRemove: (item: AgentItem) => void;
  /** Which secrets of the agent an item uses, in a few words. */
  secretsOf: (item: AgentItem) => SecretLine | undefined;
  /** Resets list expansion when switching agents. */
  resetKey?: string;
}

function SelectedSection({
  title,
  addLabel,
  emptyLabel,
  emptyHint,
  items,
  failure,
  onAdd,
  onInfo,
  onRemove,
  secretsOf,
  resetKey,
}: SelectedSectionProps) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const headingId = useId();
  const { getServerStatusIconProps: statusOf } = useMCPServerManager({
    observeToolAuthorization: workspace,
  });
  const itemStatus = (item: AgentItem) => {
    if (item.kind === 'mcp') {
      return getMcpStatus(item.server, statusOf(item.server.serverName), localize);
    }
    if (item.kind === 'tool' && item.unavailable) {
      return {
        label: localize('com_ui_tools_unavailable_status'),
        tone: 'bg-status-warning',
      };
    }
    return undefined;
  };
  const notice = failure != null && (
    <LoadError
      beside
      className="mb-1.5"
      title={localize('com_ui_tools_load_error')}
      failure={failure}
    />
  );
  if (workspace) {
    return (
      <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-2">
        <RowHead id={headingId} label={title} info={emptyHint}>
          <AddButton showLabel label={localize('com_ui_add_tool')} onClick={onAdd} />
        </RowHead>
        {notice}
        <List
          minRows={1}
          items={items}
          resetKey={resetKey}
          getKey={(item) => `${item.kind}:${item.id}`}
          empty={notice ? undefined : { icon: Wrench, title: emptyLabel }}
          renderItem={(item) => (
            <ToolRow
              item={item}
              onInfo={onInfo}
              status={itemStatus(item)}
              onRemove={isMemoryItem(item) ? undefined : onRemove}
              secrets={secretsOf(item)}
            />
          )}
        />
      </section>
    );
  }
  return (
    <section aria-labelledby={headingId} className="mb-3 flex flex-col">
      <div className="mb-1 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <h3
            id={headingId}
            className="text-text-secondary text-2xs truncate font-medium tracking-wide uppercase"
          >
            {title}
          </h3>
          <InfoHoverCard text={emptyHint} />
        </div>
        <button
          type="button"
          onClick={onAdd}
          aria-label={addLabel}
          data-return-focus
          className="text-text-secondary hover:bg-surface-secondary hover:text-text-primary focus-visible:ring-focus-control inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs font-medium transition focus:outline-hidden focus-visible:ring-2"
        >
          <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
          {localize('com_ui_add')}
        </button>
      </div>
      {notice}
      {items.length === 0 ? (
        !notice && <EmptyState icon={Wrench} title={emptyLabel} />
      ) : (
        <ul className="flex flex-col gap-1.5">
          {items.map((item) => (
            <li key={`${item.kind}:${item.id}`}>
              <ToolRow
                item={item}
                onInfo={onInfo}
                status={item.kind === 'tool' && item.unavailable ? itemStatus(item) : undefined}
                onRemove={isMemoryItem(item) ? undefined : onRemove}
                secrets={secretsOf(item)}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
