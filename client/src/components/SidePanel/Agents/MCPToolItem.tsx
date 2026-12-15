import { useId, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button, Checkbox, InfoHoverCard, Label, Switch } from '@librechat/client';
import type { AgentToolType, AgentToolApprovalMode } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import ApprovalOption from './ApprovalOption';
import { Collapse } from '~/components/ui';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

interface MCPToolItemProps {
  tool: AgentToolType;
  isSelected: boolean;
  isDeferred: boolean;
  isProgrammatic: boolean;
  isBackground: boolean;
  isIntent: boolean;
  /** Intent labels never reach a programmatic-only tool (no card renders for
   *  calls made from code), so the switch is shown inert with an explanation. */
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

/** One per-tool setting: its name, what it does behind an Info, and a switch at the end. */
function Option({
  label,
  info,
  checked,
  disabled = false,
  onToggle,
}: {
  label: TranslationKeys;
  info: TranslationKeys;
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  const localize = useLocalize();
  const id = useId();
  return (
    <div className="flex min-h-8 items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-1.5">
        <Label htmlFor={id} variant="row" className="w-auto min-w-0">
          {localize(label)}
        </Label>
        <InfoHoverCard text={localize(info)} />
      </div>
      <Switch
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onToggle}
        aria-label={localize(label)}
      />
    </div>
  );
}

export default function MCPToolItem({
  tool,
  isSelected,
  isDeferred,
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
  const nameId = useId();
  const checkboxId = useId();
  const detailsId = useId();

  const description = tool.metadata.description?.trim();

  return (
    <div>
      <div className="flex min-h-11 items-center gap-3">
        <Checkbox
          id={checkboxId}
          checked={isSelected}
          onCheckedChange={onToggleSelect}
          aria-labelledby={nameId}
        />
        <Label
          id={nameId}
          htmlFor={checkboxId}
          variant="row"
          className="min-w-0 flex-1 cursor-pointer truncate"
        >
          {tool.metadata.name}
        </Label>
        <Button
          type="button"
          variant="quiet"
          size="icon-sm"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
          aria-controls={detailsId}
          aria-label={`${localize('com_ui_tools_info')}: ${tool.metadata.name}`}
          className="shrink-0"
        >
          <ChevronDown
            className={cn(
              'size-4 transition-transform motion-reduce:transition-none',
              expanded && 'rotate-180',
            )}
            aria-hidden="true"
          />
        </Button>
      </div>
      <Collapse open={expanded}>
        <div id={detailsId} className="flex flex-col gap-1 ps-7 pb-2">
          <p className="text-text-secondary max-h-44 overflow-y-auto pb-1 text-xs leading-relaxed whitespace-pre-wrap">
            {description || localize('com_ui_mcp_no_description')}
          </p>
          {onApprovalModeChange && (
            <div className="flex min-h-8 items-center justify-between gap-3">
              <Label variant="row" className="w-auto min-w-0">
                {localize('com_ui_tool_approval_mode')}
              </Label>
              <ApprovalOption
                constraint={approvalConstraint}
                agentId={approvalAgentId}
                toolName={tool.tool_id}
                mode={approvalMode}
                onChange={onApprovalModeChange}
                disabled={!approvalsEnabled}
              />
            </div>
          )}
          {deferredToolsEnabled && (
            <Option
              label="com_ui_mcp_defer_loading"
              info="com_ui_mcp_click_to_defer"
              checked={isDeferred}
              onToggle={onToggleDefer}
            />
          )}
          {backgroundToolsEnabled && (
            <Option
              label="com_ui_mcp_background"
              info="com_ui_mcp_click_to_background"
              checked={isBackground}
              onToggle={onToggleBackground}
            />
          )}
          {programmaticToolsEnabled && (
            <Option
              label="com_ui_mcp_programmatic"
              info={
                programmaticToolsAvailable
                  ? 'com_ui_mcp_click_to_programmatic'
                  : 'com_ui_mcp_programmatic_requires_code'
              }
              checked={isProgrammatic}
              disabled={!programmaticToolsAvailable && !isProgrammatic}
              onToggle={onToggleProgrammatic}
            />
          )}
          {toolIntentsEnabled && (
            <Option
              label="com_ui_mcp_intent"
              info={
                intentDisabled ? 'com_ui_mcp_intent_programmatic' : 'com_ui_mcp_click_to_intent'
              }
              checked={isIntent}
              disabled={intentDisabled}
              onToggle={onToggleIntent}
            />
          )}
        </div>
      </Collapse>
    </div>
  );
}
