import { useId, useState } from 'react';
import { ChevronDown, KeyRound, Code, Trash2 } from 'lucide-react';
import {
  Button,
  Chip,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Switch,
  disclosureChevronVariants,
} from '@librechat/client';
import type { AgentSecret } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';
import { Glyph, Name } from './parts';
import { Details } from './About';
import { cn } from '~/utils';

/** One secret of the agent. It opens to the list of who may use it. */
export default function Card({
  secret,
  isOff,
  saving,
  onCoding,
  onEdit,
  onRemove,
}: {
  secret: AgentSecret;
  /** The operator turned secrets off: it can be removed, and nothing else. */
  isOff?: boolean;
  /** The state a switch is on its way to, while it is saved. */
  saving?: boolean;
  onCoding: (on: boolean, from: HTMLElement) => void;
  onEdit: (from: HTMLElement) => void;
  onRemove: (from: HTMLElement) => void;
}) {
  const id = useId();
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const coding = saving ?? secret.uses.coding;
  const hasHost = secret.hosts.length > 0;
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
            {!isOff && !open && coding && (
              <span className="mt-2 flex flex-wrap gap-1.5">
                <Chip tone="surface">{localize('com_ui_run_code')}</Chip>
              </span>
            )}
          </div>
        </div>
        <CollapsibleContent motion="height">
          <div className="border-border-light border-t px-3 pb-2 sm:ps-10">
            <h3 className="pt-3 text-sm font-medium">{localize('com_ui_secret_who')}</h3>
            <div className="flex min-h-11 items-center gap-2.5 py-1.5">
              <Glyph icon={Code} />
              <span className="min-w-0 flex-1">
                <span id={`${id}-coding`} className="block text-sm font-medium">
                  {localize('com_ui_run_code')}
                </span>
                <span
                  id={`${id}-detail`}
                  className="text-text-secondary block text-xs wrap-anywhere"
                >
                  {hasHost
                    ? localize('com_ui_secret_used_as', { 0: secret.name })
                    : localize('com_ui_secret_needs_host')}
                </span>
              </span>
              <Switch
                aria-labelledby={`${id}-coding`}
                aria-describedby={`${id}-detail`}
                checked={coding}
                disabled={saving != null || (!hasHost && !coding)}
                onCheckedChange={(on) => {
                  const from = document.activeElement;
                  if (from instanceof HTMLElement) onCoding(on, from);
                }}
              />
            </div>
          </div>
        </CollapsibleContent>
      </li>
    </Collapsible>
  );
}
