import { useId, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { Controller, useFormContext } from 'react-hook-form';
import { Button, Label, TooltipAnchor, useToastContext } from '@librechat/client';
import type { AgentForm } from '~/common';
import { useWorkspace } from '~/components/Workspace/presentation';
import BackButton from '~/components/SidePanel/BackButton';
import { useAgentPanelContext } from '~/Providers';
import MaxAgentSteps from './MaxAgentSteps';
import { groupHeadingClass } from './ui';
import AgentChain from './AgentChain';
import { useLocalize } from '~/hooks';
import { Panel } from '~/common';

export default function AdvancedPanel() {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const agentIdButtonId = useId();
  const { showToast } = useToastContext();
  const { watch, control } = useFormContext<AgentForm>();
  const currentAgentId = watch('id');
  const chainIds = watch('agent_ids');
  const [copied, setCopied] = useState(false);

  const { setActivePanel } = useAgentPanelContext();

  const handleCopyAgentId = async () => {
    if (!currentAgentId) return;
    try {
      await navigator.clipboard.writeText(currentAgentId);
      setCopied(true);
      showToast({ message: localize('com_ui_agent_id_copied'), status: 'success' });
      setTimeout(() => setCopied(false), 1500);
    } catch {
      showToast({ message: localize('com_ui_error'), status: 'error' });
    }
  };

  return (
    <div className="mb-1 flex w-full flex-col gap-4 text-sm">
      {/* A page shows this view as a tab, so it needs no way back of its own. */}
      {!workspace && (
        <header className="grid grid-cols-[auto_1fr_auto] items-center gap-2 pt-1">
          <BackButton onClick={() => setActivePanel(Panel.builder)} />
          <h2 className="text-text-primary text-center text-base font-semibold">
            {localize('com_ui_advanced_settings')}
          </h2>
          <span
            aria-hidden="true"
            className="size-theme-button min-h-theme-target min-w-theme-target"
          />
        </header>
      )}

      <div
        /* A page spaces these like its other rows: one row gap, a divider, the next row. */
        className={workspace ? 'flex flex-col gap-3' : 'flex flex-col gap-5 px-2 pb-2'}
      >
        <section className="flex flex-col gap-3">
          {/* On a page the section it sits in already names the group. */}
          {!workspace && <span className={groupHeadingClass}>{localize('com_ui_essentials')}</span>}
          <MaxAgentSteps />
        </section>

        {(chainIds?.length ?? 0) > 0 && (
          <Controller
            name="agent_ids"
            control={control}
            defaultValue={[]}
            render={({ field }) => <AgentChain field={field} currentAgentId={currentAgentId} />}
          />
        )}

        {currentAgentId && (
          <div
            className={
              workspace
                ? 'border-border-light flex min-h-12 items-center gap-3 border-t'
                : 'border-border-light flex items-center gap-3 border-t pt-3'
            }
          >
            {/* Labelled like the fields above it; the value takes whatever width is left. */}
            <Label htmlFor={agentIdButtonId} className="text-1xs w-auto shrink-0 font-medium">
              {localize('com_ui_agent_id')}
            </Label>
            <div className="flex min-w-0 flex-1 justify-end">
              <TooltipAnchor
                description={currentAgentId}
                render={
                  <Button
                    id={agentIdButtonId}
                    variant="quiet"
                    onClick={handleCopyAgentId}
                    aria-label={localize('com_ui_agent_id_copy')}
                    className="hover:bg-surface-secondary -me-2 h-auto max-w-full gap-1.5 px-2 py-1"
                  >
                    <code className="min-w-0 truncate font-mono text-xs">{currentAgentId}</code>
                    <span
                      className="t-icon-swap"
                      data-state={copied ? 'b' : 'a'}
                      aria-hidden="true"
                    >
                      <span className="t-icon" data-icon="a">
                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      </span>
                      <span className="t-icon" data-icon="b">
                        <Check className="text-status-success h-3.5 w-3.5" aria-hidden="true" />
                      </span>
                    </span>
                  </Button>
                }
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
