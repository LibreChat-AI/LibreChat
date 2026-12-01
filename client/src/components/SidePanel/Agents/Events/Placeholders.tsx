import { useMemo, useState } from 'react';
import { Braces } from 'lucide-react';
import { MenuButton } from '@ariakit/react';
import { Button, DropdownPopup } from '@librechat/client';
import {
  refusedPlaceholders,
  providerFields,
  placeholders,
  placeable,
} from 'librechat-data-provider';
import type { KeyboardEvent } from 'react';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';

/** What each field a placeholder may name is called in the editor. */
export const fieldLabels: Record<string, TranslationKeys> = {
  repo: 'com_ui_events_field_repo',
  number: 'com_ui_events_field_number',
  actor: 'com_ui_events_field_actor',
  bot: 'com_ui_events_field_bot',
  url: 'com_ui_events_field_url',
  base: 'com_ui_events_field_base',
  sha: 'com_ui_events_field_sha',
  'review.state': 'com_ui_events_field_review_state',
  'check.conclusion': 'com_ui_events_field_check_conclusion',
  outcome: 'com_ui_events_field_outcome',
  identifier: 'com_ui_events_field_identifier',
  type: 'com_ui_events_field_type',
};

const braced = (name: string) => `{{${name}}}`;

/**
 * The editor's part of a subscription's instructions that places event fields: a menu that
 * inserts a placeholder for a field the chosen events fill in, a note on why text people wrote
 * is not offered, and what the instructions place that will not be filled in.
 */
export default function Placeholders({
  menuId,
  provider,
  events,
  prompt,
  onInsert,
}: {
  menuId: string;
  provider: string;
  /** The events the subscription listens for; what they fill in is offered. */
  events: readonly string[];
  prompt: string;
  onInsert: (placeholder: string) => void;
}) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const offered = useMemo(() => placeable(events), [events]);
  const refused = useMemo(() => refusedPlaceholders(prompt, provider), [prompt, provider]);
  /**
   * What the instructions place that the chosen events will not fill: a field the provider has
   * but none of these events carries is filled in with nothing, and a name the provider does not
   * know is left as written, as the server does.
   */
  const { empty, unknown } = useMemo(() => {
    const filled = new Set(offered.map((entry) => entry.name));
    const known = new Set(providerFields(provider).map((entry) => entry.name));
    const rest = placeholders(prompt).filter(
      (name) => !filled.has(name) && !refused.includes(name),
    );
    return {
      empty: rest.filter((name) => known.has(name)),
      unknown: rest.filter((name) => !known.has(name)),
    };
  }, [offered, prompt, provider, refused]);

  const items = offered.map((entry) => ({
    label: `${localize(fieldLabels[entry.name] ?? 'com_ui_events_field_fallback')} ${braced(entry.name)}`,
    onClick: () => {
      onInsert(braced(entry.name));
      setOpen(false);
    },
  }));

  return (
    <div className="space-y-1">
      {/* The dialog answers Escape first and marks it handled so that it stays open, and Ariakit
          then leaves a handled Escape alone; the menu renders in place, so its Escape reaches
          this element, which closes it. */}
      <div
        className="flex items-center gap-2"
        onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
          if (event.key === 'Escape' && open) setOpen(false);
        }}
      >
        <DropdownPopup
          menuId={menuId}
          // The dialog traps focus, so a menu portaled to the body could not be used.
          portal={false}
          focusLoop
          unmountOnHide
          isOpen={open}
          setIsOpen={setOpen}
          trigger={
            <Button
              asChild
              size="sm"
              variant="outline"
              disabled={offered.length === 0}
              aria-describedby={`${menuId}-note`}
            >
              <MenuButton>
                <Braces className="size-4" aria-hidden="true" />
                {localize('com_ui_events_fields_insert')}
              </MenuButton>
            </Button>
          }
          items={items}
        />
      </div>
      <p id={`${menuId}-note`} className="text-text-secondary text-xs">
        {localize(offered.length === 0 ? 'com_ui_events_fields_none' : 'com_ui_events_fields_note')}
      </p>
      {refused.length > 0 && (
        <p role="alert" data-testid="event-fields-refused" className="text-text-warning text-xs">
          {localize('com_ui_events_fields_refused', { 0: refused.map(braced).join(', ') })}
        </p>
      )}
      {empty.length > 0 && (
        <p data-testid="event-fields-empty" className="text-text-secondary text-xs">
          {localize('com_ui_events_fields_empty', { 0: empty.map(braced).join(', ') })}
        </p>
      )}
      {unknown.length > 0 && (
        <p data-testid="event-fields-unknown" className="text-text-secondary text-xs">
          {localize('com_ui_events_fields_unknown', { 0: unknown.map(braced).join(', ') })}
        </p>
      )}
    </div>
  );
}
