import { useId, useState, useMemo, useCallback } from 'react';
import { useFormContext, useWatch } from 'react-hook-form';
import { OGDialog, OGDialogTemplate, useToastContext } from '@librechat/client';
import {
  PermissionTypes,
  Permissions,
  SkillsScope,
  AgentCapabilities,
  resolveAgentSkillsScope,
} from 'librechat-data-provider';
import type { TPlugin } from 'librechat-data-provider';
import type { CapabilityFileCounts } from './items/capabilities';
import type { AgentItem } from './items/types';
import type { AgentForm } from '~/common';
import { useAgentFileEntries, useAgentItems, useResolvedSkills } from './hooks';
import { useSkillsInfiniteQuery, useDeleteAgentAction } from '~/data-provider';
import { useAgentCapabilities, useLocalize, useHasAccess } from '~/hooks';
import { AddButton, RowHead } from '~/components/Workspace/Page/Section';
import { useWorkspace } from '~/components/Workspace/presentation';
import { requiresFileManagerRemoval } from './items/capabilities';
import { useRemoveMCPTool, useVisibleTools } from '~/hooks/MCP';
import ToolsMarketplaceDialog from './ToolsMarketplaceDialog';
import { computeToggleAction } from './items/mutations';
import { useAgentPanelContext } from '~/Providers';
import ItemDialog from './ItemDialog/ItemDialog';
import { mcpAllToken } from './items/selectors';
import { isEphemeralAgent } from '~/common';
import SkillsSection from './SkillsSection';
import FilesDialog from '../Files/Dialog';
import { useApplyToggle } from './toggle';
import SkillsDialog from './SkillsDialog';
import Groups from '../Builder/Groups';
import SkillsRow from './SkillsRow';
import ToolRow from './ToolRow';

interface Props {
  agentId: string;
}

export default function ToolsSection({ agentId }: Props) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [open, setOpen] = useState(false);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [dialogItem, setDialogItem] = useState<AgentItem | null>(null);
  const [pendingActionRemoval, setPendingActionRemoval] = useState<string | null>(null);
  const [pendingMcpRemoval, setPendingMcpRemoval] = useState<string | null>(null);

  const { control } = useFormContext<AgentForm>();
  const workspace = useWorkspace();
  const applyToggle = useApplyToggle();
  const { agentsConfig, regularTools, mcpServersMap } = useAgentPanelContext();
  const mcpServerNames = useMemo(() => Array.from(mcpServersMap?.keys() ?? []), [mcpServersMap]);
  const { removeTool: removeMCPTool } = useRemoveMCPTool({ serverNames: mcpServerNames });
  const deleteAgentAction = useDeleteAgentAction({
    onSuccess: () => {
      showToast({
        message: localize('com_ui_delete_action_success'),
        status: 'success',
      });
    },
    onError: (error) => {
      showToast({
        message: (error as Error).message || localize('com_ui_delete_action_error'),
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

  const { catalog, selected, tools } = useAgentItems({
    agentId,
    skills: resolvedSkills,
    skillsPermission: showSkills,
  });

  const { contextFiles, knowledgeFiles, codeFiles } = useAgentFileEntries();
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
      if (applyToggle(patch)) {
        return;
      }
      switch (patch.type) {
        case 'configure':
          setDialogItem(item);
          break;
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
    [applyToggle, opensFileManagerOnRemove],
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

  /** MCP rows show how many of the server's tools are enabled for this agent, not
   * the total the server exposes, so the count reflects what the agent can use. */
  const toolItems = useMemo(() => {
    const enabled = new Set(tools);
    return [...selected, ...unlistedMcpItems]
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
  }, [selected, unlistedMcpItems, tools]);
  const skillItems = useMemo(() => selected.filter((item) => item.kind === 'skill'), [selected]);

  /** Removal lives in an item's own dialog, offered only where it does not have its own control
   *  there already: a switch for a capability, the files for a file-backed tool, the settings
   *  of an orchestration tool. */
  const removable =
    dialogItem != null &&
    [...selected, ...unlistedMcpItems].some(
      (item) => item.kind === dialogItem.kind && item.id === dialogItem.id,
    ) &&
    (dialogItem.kind !== 'builtin' ||
      (dialogItem.id === AgentCapabilities.file_search && !opensFileManagerOnRemove(dialogItem)));

  /** In the panel both file rows open one Files dialog; the page keeps one dialog per item. */
  const { contextEnabled } = useAgentCapabilities(agentsConfig?.capabilities);
  const filesOpen =
    !workspace &&
    dialogItem?.kind === 'builtin' &&
    (dialogItem.id === AgentCapabilities.file_search || dialogItem.id === 'context');
  const fileSearchOffered = catalog.some(
    (item) => item.kind === 'builtin' && item.id === AgentCapabilities.file_search,
  );
  const removeFromAgent =
    !workspace && removable
      ? () => {
          setDialogItem(null);
          handleQuickRemove(dialogItem);
        }
      : undefined;

  const dialogs = (
    <>
      {open && <ToolsMarketplaceDialog open={open} onOpenChange={setOpen} agentId={agentId} />}
      {skillsOpen && (
        <SkillsDialog open={skillsOpen} onOpenChange={setSkillsOpen} agentId={agentId} />
      )}
      <ItemDialog
        item={filesOpen ? null : dialogItem}
        agentId={agentId}
        onClose={() => setDialogItem(null)}
        onRemove={removeFromAgent}
      />
      {!workspace && (
        <FilesDialog
          open={filesOpen}
          agentId={agentId}
          search={fileSearchOffered ? knowledgeFiles : undefined}
          context={contextEnabled ? contextFiles : undefined}
          onClose={() => setDialogItem(null)}
          onRemove={filesOpen ? removeFromAgent : undefined}
        />
      )}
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

  if (!workspace) {
    return (
      <>
        <Groups
          catalog={catalog}
          selected={selected}
          tools={[
            ...toolItems.filter((item) => item.kind !== 'builtin'),
            /** All and Off keep the earlier picks for a later Selected, but they grant nothing. */
            ...(showSkills && skillsMode === SkillsScope.selected ? skillItems : []),
          ]}
          files={{ knowledge: knowledgeFiles.length, context: contextFiles.length }}
          agentId={agentId}
          onAdd={() => setOpen(true)}
          onManage={setDialogItem}
          onToggle={(item, on) => {
            if (!on) {
              handleQuickRemove(item);
              return;
            }
            /** A capability that cannot work yet opens its dialog instead of switching on
             *  without what it needs. */
            if (item.status === 'needs_setup') {
              setDialogItem(item);
              return;
            }
            const patch = computeToggleAction(item, { selected: false });
            if (!applyToggle(patch)) {
              setDialogItem(item);
            }
          }}
        >
          {showSkills && <SkillsRow onAdd={() => setSkillsOpen(true)} />}
        </Groups>
        {dialogs}
      </>
    );
  }

  return (
    <>
      <SelectedSection
        title={localize('com_ui_tools_section_title')}
        addLabel={localize('com_ui_add_tools')}
        emptyHint={localize('com_ui_tools_empty_hint')}
        items={toolItems}
        onAdd={() => setOpen(true)}
        onInfo={setDialogItem}
        onRemove={handleQuickRemove}
      />
      {showSkills && (
        <SkillsSection
          items={skillItems}
          onAdd={() => setSkillsOpen(true)}
          onInfo={setDialogItem}
          onRemove={handleQuickRemove}
        />
      )}
      {dialogs}
    </>
  );
}

interface SelectedSectionProps {
  title: string;
  addLabel: string;
  emptyHint: string;
  items: AgentItem[];
  onAdd: () => void;
  onInfo: (item: AgentItem) => void;
  onRemove: (item: AgentItem) => void;
}

/** The page's list of what the agent carries: the label, a line about it while it is empty,
 *  and Add at the end. */
function SelectedSection({
  title,
  addLabel,
  emptyHint,
  items,
  onAdd,
  onInfo,
  onRemove,
}: SelectedSectionProps) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="flex flex-col pb-2">
      <RowHead id={headingId} label={title} info={emptyHint}>
        <AddButton label={addLabel} onClick={onAdd} />
      </RowHead>
      {items.length > 0 && (
        <ul className="-mx-2 flex flex-col">
          {items.map((item) => (
            <li key={`${item.kind}:${item.id}`}>
              <ToolRow item={item} onInfo={onInfo} onRemove={onRemove} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
