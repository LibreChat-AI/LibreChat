import { useState } from 'react';
import { ChevronDown, KeyRound, Trash2 } from 'lucide-react';
import {
  Button,
  Chip,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  disclosureChevronVariants,
} from '@librechat/client';
import type { AgentSecret, AgentSecretTool } from 'librechat-data-provider';
import type { Uses } from './uses';
import { useLocalize } from '~/hooks';
import { useToolName } from './text';
import { Details } from './About';
import { Name } from './parts';
import { cn } from '~/utils';
import Who from './Who';

/** One secret of the agent. It opens to the list of who may use it. */
export default function Card({
  secret,
  secrets,
  tools,
  isOff,
  saving,
  onUses,
  onEdit,
  onRemove,
}: {
  secret: AgentSecret;
  /** All of the agent's, as another one can fill a field already. */
  secrets: AgentSecret[];
  tools: AgentSecretTool[];
  /** The operator turned secrets off: it can be removed, and nothing else. */
  isOff?: boolean;
  /** What the switches are on their way to, while it is saved. */
  saving?: Uses;
  onUses: (uses: Uses, from: HTMLElement | null) => void;
  onEdit: (from: HTMLElement) => void;
  onRemove: (from: HTMLElement) => void;
}) {
  const localize = useLocalize();
  const toolName = useToolName();
  const [open, setOpen] = useState(false);
  const used = tools.filter(({ tool }) =>
    secret.uses.fields?.some((use) => use.tool === tool && !use.changed),
  );
  const isCoding = !isOff && secret.uses.coding;
  return (
    <Collapsible open={open} onOpenChange={setOpen} asChild>
      <li className="border-border-light rounded-xl border">
        <div className="flex items-start gap-3 p-3">
          <KeyRound
            className={cn(
              'mt-0.5 size-4 shrink-0 max-sm:hidden',
              secret.saved || isOff ? 'text-text-secondary' : 'text-status-error',
            )}
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1">
            {/* Buttons are taller where they are touched, so there they get a line of their own. */}
            <div className="flex gap-3 max-sm:-mt-2 max-sm:items-center sm:items-start">
              <span className="min-w-0 flex-1">
                <Name>{secret.name}</Name>
              </span>
              <span className="flex shrink-0 items-center gap-0.5 sm:-my-1">
                {!isOff && (
                  <Button
                    variant={secret.saved ? 'quiet' : 'submit'}
                    size="xs"
                    className={secret.saved ? undefined : 'me-1'}
                    aria-label={localize(
                      secret.saved ? 'com_ui_secret_edit_name' : 'com_ui_secret_add_value_name',
                      { 0: secret.name },
                    )}
                    onClick={(event) => onEdit(event.currentTarget)}
                  >
                    {localize(secret.saved ? 'com_ui_edit' : 'com_ui_secret_add_value')}
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={localize('com_ui_secret_remove_name', { 0: secret.name })}
                  onClick={(event) => onRemove(event.currentTarget)}
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                </Button>
                {!isOff && (
                  <CollapsibleTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={localize('com_ui_secret_who_name', { 0: secret.name })}
                    >
                      <ChevronDown
                        className={disclosureChevronVariants({
                          expanded: open,
                          className: 'size-4',
                        })}
                        aria-hidden="true"
                      />
                    </Button>
                  </CollapsibleTrigger>
                )}
              </span>
            </div>
            <Details secret={secret} isOff={isOff} />
            {!open && (isCoding || used.length > 0) && (
              <span className="mt-2 flex flex-wrap gap-1.5">
                {isCoding && <Chip tone="surface">{localize('com_ui_run_code')}</Chip>}
                {used.map((tool) => (
                  <Chip key={tool.tool} tone="surface">
                    {toolName(tool)}
                  </Chip>
                ))}
              </span>
            )}
          </div>
        </div>
        <CollapsibleContent motion="height">
          <Who secret={secret} secrets={secrets} tools={tools} saving={saving} onChange={onUses} />
        </CollapsibleContent>
      </li>
    </Collapsible>
  );
}
