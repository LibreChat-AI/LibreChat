import { useState } from 'react';
import { Button, TooltipAnchor } from '@librechat/client';
import { Check, Clock, Code2, Captions, ChevronDown, Zap } from 'lucide-react';
import type { AgentToolType, AgentToolApprovalMode } from 'librechat-data-provider';
import ApprovalOption from './ApprovalOption';
import { Collapse } from '~/components/ui';
import OptionToggle from './OptionToggle';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

interface MCPToolItemProps {
  tool: AgentToolType;
  isSelected: boolean;
  isDeferred: boolean;
  customDefer?: boolean;
  isProgrammatic: boolean;
  isBackground: boolean;
  isIntent: boolean;
  /** Intent labels never reach a programmatic-only tool (no card renders for
   *  calls made from code), so the toggle is shown inert with an explanation. */
  intentDisabled: boolean;
  deferredToolsEnabled: boolean;
  programmaticToolsEnabled: boolean;
  programmaticToolsAvailable: boolean;
  backgroundToolsEnabled: boolean;
  toolIntentsEnabled: boolean;
  onToggleSelect: () => void;
  onToggleDefer: () => void;
  onToggleProgrammatic: () => void;
  onToggleBackground: () => void;
  onToggleIntent: () => void;
  approvalConstraint?: 'ask' | 'deny';
  approvalAgentId?: string;
  approvalMode?: AgentToolApprovalMode;
  approvalsEnabled?: boolean;
  onApprovalModeChange?: (mode?: AgentToolApprovalMode) => void;
}

export default function MCPToolItem({
  tool,
  isSelected,
  isDeferred,
  customDefer = isDeferred,
  onToggleDefer,
  onToggleSelect,
  isProgrammatic,
  onToggleProgrammatic,
  isBackground,
  onToggleBackground,
  isIntent,
  intentDisabled,
  onToggleIntent,
  deferredToolsEnabled,
  programmaticToolsEnabled,
  programmaticToolsAvailable,
  backgroundToolsEnabled,
  toolIntentsEnabled,
  approvalMode,
  approvalConstraint,
  approvalAgentId,
  approvalsEnabled,
  onApprovalModeChange,
}: MCPToolItemProps) {
  const localize = useLocalize();
  const [expanded, setExpanded] = useState(false);

  const description = tool.metadata.description?.trim();
  const detailsId = `mcp-tool-details-${tool.tool_id}`;

  return (
    <div className="overflow-hidden rounded-lg">
      <div className="hover:bg-surface-secondary relative flex min-h-12 flex-col rounded-lg pe-9 transition-colors @[39rem]:flex-row @[39rem]:items-center">
        <Button
          variant="row-content"
          type="button"
          onClick={onToggleSelect}
          aria-pressed={isSelected}
          aria-label={tool.metadata.name}
          className="min-h-9 w-full min-w-0 flex-1"
        >
          <span
            aria-hidden="true"
            className={cn(
              'border-border-control flex size-4 shrink-0 items-center justify-center rounded border transition-colors',
              isSelected && 'bg-surface-inverted text-text-inverted',
            )}
          >
            {isSelected && <Check className="size-4" />}
          </span>
          <span className="text-text-primary min-w-0 flex-1 truncate text-sm">
            {tool.metadata.name}
          </span>
        </Button>
        <div className="-me-8 grid shrink-0 auto-cols-fr grid-flow-col grid-cols-(--option-columns) place-items-center gap-x-0.5 pb-2 @[39rem]:me-0 @[39rem]:pb-0">
          {deferredToolsEnabled && (
            <OptionToggle
              icon={Clock}
              pressed={isDeferred}
              label={localize('com_ui_mcp_defer_loading')}
              tooltip={localize('com_ui_mcp_click_to_defer')}
              activeClass="border-series-4 text-series-4 hover:text-series-4"
              disabled={!isSelected && !customDefer}
              onToggle={onToggleDefer}
            />
          )}
          {programmaticToolsEnabled && (
            <OptionToggle
              icon={Code2}
              pressed={isProgrammatic}
              label={localize('com_ui_mcp_programmatic')}
              tooltip={localize(
                programmaticToolsAvailable
                  ? 'com_ui_mcp_click_to_programmatic'
                  : 'com_ui_mcp_programmatic_requires_code',
              )}
              activeClass="border-series-6 text-series-6 hover:text-series-6"
              disabled={!isProgrammatic && (!isSelected || !programmaticToolsAvailable)}
              onToggle={onToggleProgrammatic}
            />
          )}
          {backgroundToolsEnabled && (
            <OptionToggle
              icon={Zap}
              pressed={isBackground}
              label={localize('com_ui_mcp_background')}
              tooltip={localize('com_ui_mcp_click_to_background')}
              activeClass="border-series-1 text-series-1 hover:text-series-1"
              disabled={!isSelected && !isBackground}
              onToggle={onToggleBackground}
            />
          )}
          {toolIntentsEnabled && (
            <OptionToggle
              icon={Captions}
              pressed={isIntent}
              disabled={(!isSelected && !isIntent) || intentDisabled}
              label={localize('com_ui_mcp_intent')}
              tooltip={localize(
                intentDisabled ? 'com_ui_mcp_intent_programmatic' : 'com_ui_mcp_click_to_intent',
              )}
              activeClass="border-series-3 text-series-3 hover:text-series-3"
              onToggle={onToggleIntent}
            />
          )}
          {onApprovalModeChange && (
            <ApprovalOption
              constraint={approvalConstraint}
              agentId={approvalAgentId}
              toolName={tool.tool_id}
              mode={approvalMode}
              onChange={onApprovalModeChange}
              disabled={!approvalsEnabled}
              inactive={!isSelected}
            />
          )}
        </div>
        <TooltipAnchor
          description={localize('com_ui_tools_info')}
          render={
            <Button
              variant="quiet"
              size="icon-xs"
              onClick={() => setExpanded((value) => !value)}
              aria-expanded={expanded}
              aria-controls={detailsId}
              aria-label={localize('com_ui_tools_info')}
              className="absolute end-1 top-2 @[39rem]:top-1/2 @[39rem]:-translate-y-1/2"
            >
              <ChevronDown
                className={cn('size-4 motion-safe:transition-transform', expanded && 'rotate-180')}
                aria-hidden="true"
              />
            </Button>
          }
        />
      </div>
      <div id={detailsId}>
        <Collapse open={expanded}>
          <p className="text-text-secondary max-h-44 overflow-y-auto p-3 text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap">
            {description || localize('com_ui_mcp_no_description')}
          </p>
        </Collapse>
      </div>
    </div>
  );
}
