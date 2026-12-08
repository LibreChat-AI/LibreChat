import { cn, useLocalize } from '@librechat/client';
import {
  getModelLabel,
  getEndpointField,
  isAgentsEndpoint,
  isAssistantsEndpoint,
} from 'librechat-data-provider';
import type { TEndpointsConfig } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import { isDocumentId } from '../../core/documents';

type HeaderLabelProps = {
  label: string;
  hoverLabel?: string | null;
};

export { isDocumentId };

/** Skip document ids so the hover label is a real model name. */
export function getHeaderModelName(
  ...candidates: Array<string | null | undefined>
): string | undefined {
  return candidates.find(
    (value): value is string => value != null && value !== '' && !isDocumentId(value),
  );
}

/** A preset or model spec that configured the sender has chosen what the header
 *  says, and `message.sender` already honours it. Revealing the model on hover
 *  would undo that choice, so no hover label is produced at all; the sr-only
 *  "Model:" text carries the same value and goes with it. Callers pass
 *  `hasConfiguredSender` first, then the candidates `getHeaderModelName` takes. */
export function getHeaderHoverLabel(
  hasConfiguredSender: boolean | undefined,
  ...candidates: Array<string | null | undefined>
): string | undefined {
  if (hasConfiguredSender === true) {
    return undefined;
  }
  return getHeaderModelName(...candidates);
}

/** Resolves the header hover label, substituting a configured custom endpoint
 *  model label when available and falling back to the raw model id. */
export function resolveHeaderHoverLabel(
  endpointsConfig: TEndpointsConfig | null | undefined,
  endpoint: string | null | undefined,
  hasConfiguredSender: boolean | undefined,
  ...candidates: Array<string | null | undefined>
): string | undefined {
  const model = getHeaderHoverLabel(hasConfiguredSender, ...candidates);
  if (!model || !endpoint || isAgentsEndpoint(endpoint) || isAssistantsEndpoint(endpoint)) {
    return model;
  }
  const modelLabels = getEndpointField(endpointsConfig, endpoint, 'modelLabels');
  return getModelLabel(modelLabels, model) ?? model;
}

/** Both names occupy one grid cell so the slot is sized by the longer of the
 *  two and neither reflows the header as they cross over.
 *
 *  Timed off the same motion role as the timestamp and the footer actions, so a
 *  keyboard focus that reveals all three lands them together instead of staggering
 *  across the card-resize spring this used to borrow. */
const labelSlot =
  '[grid-area:1/1] truncate transition-crossfade duration-theme-normal ease-out motion-reduce:transition-none motion-reduce:transform-none motion-reduce:blur-none';

/** Provider name that crossfades to the model name. A pointer swaps it on the
 *  label itself; keyboard focus landing on the message row swaps it too, so a
 *  sighted keyboard user reaches the model the same way they reach the
 *  timestamp. The model is additionally carried in text that never hides, for
 *  screen readers that never move the visual focus at all.
 *
 *  The focus condition is the row-wide one documented on
 *  `revealOnRowHoverClasses` in `@librechat/client`: the row itself or a descendant
 *  that is not a text-entry control. Both halves matter here for the same
 *  reasons they matter to the timestamp and the footer actions. */
export default function HeaderLabel({ label, hoverLabel }: HeaderLabelProps): ReactElement {
  const localize = useLocalize();

  if (!hoverLabel || hoverLabel === label) {
    return <span className="min-w-0 truncate">{label}</span>;
  }

  return (
    <span className="group/label inline-grid max-w-full min-w-0">
      <span
        className={cn(
          labelSlot,
          'group-hover/label:blur-crossfade group-hover/label:-translate-y-1 group-hover/label:opacity-0',
          'grouped-keyboard-focus:-translate-y-1 group-focus-visible:-translate-y-1',
          'grouped-keyboard-focus:opacity-0 group-focus-visible:opacity-0',
          'group-focus-visible:blur-crossfade grouped-keyboard-focus:blur-crossfade',
        )}
      >
        {label}
      </span>
      <span
        aria-hidden="true"
        className={cn(
          labelSlot,
          'blur-crossfade translate-y-1 opacity-0',
          'group-hover/label:translate-y-0 group-hover/label:opacity-100 group-hover/label:blur-none',
          'grouped-keyboard-focus:translate-y-0 group-focus-visible:translate-y-0',
          'grouped-keyboard-focus:opacity-100 group-focus-visible:opacity-100',
          'grouped-keyboard-focus:blur-none group-focus-visible:blur-none',
        )}
      >
        {hoverLabel}
      </span>
      <span className="sr-only">{localize('com_ui_message_model', { 0: hoverLabel })}</span>
    </span>
  );
}
