import { useMemo } from 'react';
import { Plus, SlidersHorizontal } from 'lucide-react';
import { useFormContext, useWatch } from 'react-hook-form';
import { Button, Switch, TooltipAnchor } from '@librechat/client';
import { AgentCapabilities, isSubagentGraphsEnabled } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { AgentItem, BuiltinItem } from '../Tools/items/types';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type { AgentForm } from '~/common';
import { hasConfigurableSettings } from '../Tools/items/configurable';
import { isHandoffEdge } from '../Tools/items/orchestration';
import { useAgentCapabilities, useLocalize } from '~/hooks';
import { getIconForItem } from '../Tools/items/icons';
import { itemKey } from '../Tools/items/selectors';
import { useAgentPanelContext } from '~/Providers';
import { Row, ItemIcon, NeedsSetup } from './Row';
import { isEphemeralAgent } from '~/common';
import Group from './Group';

/** Built-ins that are one switch each. The others are reached through what they hold:
 *  files, or the agents they work with. */
const CAPABILITIES: ReadonlyArray<BuiltinItem['id']> = [
  AgentCapabilities.execute_code,
  AgentCapabilities.web_search,
  AgentCapabilities.artifacts,
  AgentCapabilities.artifact_tools,
  AgentCapabilities.memory,
  'ask_user_question',
  AgentCapabilities.agent_builder,
];
const FILES: ReadonlyArray<BuiltinItem['id']> = [AgentCapabilities.file_search];
/** Graph teams are managed inside the Subagents dialog, and take a row of their own only
 *  when the deployment offers graphs without plain subagents. */
const ORCHESTRATION: ReadonlyArray<BuiltinItem['id']> = [
  AgentCapabilities.subagents,
  AgentCapabilities.subagent_graphs,
  'handoffs',
];

/** File Context is offered by the deployment's capability rather than the catalog. */
const CONTEXT_ITEM: BuiltinItem = {
  kind: 'builtin',
  id: 'context',
  iconKey: 'context',
  name: 'com_agents_file_context_label',
  description: 'com_agents_file_context_description',
};

function pick(catalog: AgentItem[], ids: ReadonlyArray<BuiltinItem['id']>): BuiltinItem[] {
  const builtins = catalog.filter((item): item is BuiltinItem => item.kind === 'builtin');
  return ids.flatMap((id) => builtins.filter((item) => item.id === id));
}

function Capability({
  item,
  on,
  onToggle,
  onManage,
}: {
  item: BuiltinItem;
  on: boolean;
  onToggle: (on: boolean) => void;
  onManage: () => void;
}) {
  const localize = useLocalize();
  const { Icon } = getIconForItem(item);
  const name = localize(item.name as TranslationKeys);
  const manage = localize('com_ui_manage_item', { 0: name });
  return (
    <div className="flex min-h-10 items-center gap-3">
      <Icon className="text-text-primary size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
      <span className="flex min-w-0 flex-1 flex-col items-start">
        <span className="text-text-primary w-full truncate text-sm">{name}</span>
        {item.status === 'needs_setup' && <NeedsSetup />}
      </span>
      {hasConfigurableSettings(item) && (
        <TooltipAnchor
          description={manage}
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={manage}
              onClick={onManage}
            >
              <SlidersHorizontal className="size-4" aria-hidden="true" />
            </Button>
          }
        />
      )}
      <Switch checked={on} onCheckedChange={onToggle} aria-label={name} />
    </div>
  );
}

/**
 * Everything the agent carries, grouped the way the builder reads: the capabilities it switches
 * on, the tools attached to it, its files, and the agents it works with. Each row opens the
 * item's own dialog; the switches write the form directly.
 */
export default function Groups({
  catalog,
  selected,
  tools,
  files,
  agentId,
  onAdd,
  onManage,
  onToggle,
  children,
}: {
  catalog: AgentItem[];
  selected: AgentItem[];
  /** Attached tools, MCP servers and actions, with their live counts. */
  tools: AgentItem[];
  files: { knowledge: number; context: number };
  agentId: string;
  onAdd: () => void;
  onManage: (item: AgentItem) => void;
  onToggle: (item: AgentItem, on: boolean) => void;
  /** Rendered at the end of the Tools group, for the agent's skills. */
  children?: ReactNode;
}) {
  const localize = useLocalize();
  const { control } = useFormContext<AgentForm>();
  const { agentsConfig } = useAgentPanelContext();
  const { contextEnabled } = useAgentCapabilities(agentsConfig?.capabilities);
  const subagents = useWatch({ control, name: 'subagents' });
  const edges = useWatch({ control, name: 'edges' });

  const on = useMemo(() => new Set(selected.map(itemKey)), [selected]);
  const capabilities = pick(catalog, CAPABILITIES);
  const fileItems = contextEnabled ? [...pick(catalog, FILES), CONTEXT_ITEM] : pick(catalog, FILES);
  const graphsOnly = !catalog.some(
    (item) => item.kind === 'builtin' && item.id === AgentCapabilities.subagents,
  );
  const orchestration = pick(catalog, ORCHESTRATION).filter(
    (item) => graphsOnly || item.id !== AgentCapabilities.subagent_graphs,
  );
  const unsaved = isEphemeralAgent(agentId);

  const subtitle = (item: AgentItem): string => {
    if (item.kind === 'mcp') {
      return localize('com_agents_row_mcp', {
        0: item.toolCount,
        1: item.server.tools?.length ?? 0,
      });
    }
    if (item.kind === 'action') {
      return localize('com_agents_row_action', { count: item.endpointCount });
    }
    if (item.kind === 'tool') {
      return localize('com_agents_row_tool');
    }
    if (item.kind === 'skill') {
      return localize('com_ui_skill');
    }
    if (item.id === 'file_search' || item.id === 'context') {
      if (unsaved) {
        return localize('com_agents_file_context_disabled');
      }
      const count = item.id === 'context' ? files.context : files.knowledge;
      return localize('com_agents_row_files', { count });
    }
    if (item.id === 'subagents') {
      /** Graph teams live in this row's dialog and run without plain subagents on. */
      const teams = isSubagentGraphsEnabled(subagents, agentsConfig?.capabilities)
        ? (subagents?.graphs?.length ?? 0)
        : 0;
      if (subagents?.enabled !== true) {
        return teams > 0
          ? localize('com_agents_row_teams', { count: teams })
          : localize('com_ui_off');
      }
      const count = subagents.agent_ids?.length ?? 0;
      if (subagents.allowSelf === false) {
        return localize('com_agents_row_agents', { count });
      }
      return count > 0
        ? localize('com_agents_row_self_agents', { count })
        : localize('com_agents_row_self');
    }
    if (item.id === 'subagent_graphs') {
      const count = isSubagentGraphsEnabled(subagents, agentsConfig?.capabilities)
        ? (subagents?.graphs?.length ?? 0)
        : 0;
      return count > 0 ? localize('com_agents_row_teams', { count }) : localize('com_ui_off');
    }
    const targets = new Set(
      (edges ?? []).filter(isHandoffEdge).flatMap((edge) => [edge.to].flat()),
    );
    return targets.size > 0
      ? localize('com_agents_row_agents', { count: targets.size })
      : localize('com_ui_none');
  };

  const row = (item: AgentItem) => (
    <li key={itemKey(item)}>
      <Row
        icon={<ItemIcon item={item} />}
        title={item.kind === 'builtin' ? localize(item.name as TranslationKeys) : item.name}
        subtitle={subtitle(item)}
        status={item.status === 'needs_setup' ? <NeedsSetup /> : undefined}
        onManage={() => onManage(item)}
      />
    </li>
  );

  return (
    <>
      {capabilities.length > 0 && (
        <Group
          title={localize('com_agents_section_capabilities')}
          info={localize('com_agents_capabilities_info')}
        >
          <ul className="flex flex-col">
            {capabilities.map((item) => (
              <li key={item.id}>
                <Capability
                  item={item}
                  on={on.has(itemKey(item))}
                  onToggle={(next) => onToggle(item, next)}
                  onManage={() => onManage(item)}
                />
              </li>
            ))}
          </ul>
        </Group>
      )}

      <Group
        title={localize('com_ui_tools_section_title')}
        action={
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={localize('com_ui_add_tools')}
            onClick={onAdd}
          >
            <Plus className="size-4" aria-hidden="true" />
            {localize('com_ui_add')}
          </Button>
        }
      >
        {tools.length > 0 ? (
          <ul className="flex flex-col gap-1">{tools.map(row)}</ul>
        ) : (
          <p className="text-text-secondary py-3 text-center text-sm">
            {localize('com_ui_tools_empty')}
          </p>
        )}
        {children}
      </Group>

      {fileItems.length > 0 && (
        <Group title={localize('com_agents_section_files')}>
          <ul className="flex flex-col gap-1">{fileItems.map(row)}</ul>
        </Group>
      )}

      {orchestration.length > 0 && (
        <Group title={localize('com_agents_section_orchestration')}>
          <ul className="flex flex-col gap-1">{orchestration.map(row)}</ul>
        </Group>
      )}
    </>
  );
}
