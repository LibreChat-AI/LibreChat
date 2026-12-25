import { HatGlasses } from 'lucide-react';
import { Button, Chip, TooltipAnchor } from '@librechat/client';
import { useShortcutAriaKey, useShortcutHint } from '~/hooks/useKeyboardShortcuts';
import useTemporaryChat from '~/hooks/Conversations/useTemporaryChat';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

export function TemporaryChat() {
  const localize = useLocalize();
  const { show, isTemporary, isEnforced, toggle } = useTemporaryChat();
  const tooltipDescription = useShortcutHint('toggleTemporaryChat', localize('com_ui_temporary'));
  const ariaKey = useShortcutAriaKey('toggleTemporaryChat');

  if (!show) {
    return null;
  }

  const label = isEnforced ? localize('com_ui_temporary_enforced') : localize('com_ui_temporary');

  return (
    <div className="relative flex flex-wrap items-center gap-2">
      <TooltipAnchor
        description={isEnforced ? label : tooltipDescription}
        render={
          <Button
            type="button"
            size="icon"
            variant="header-action"
            onClick={toggle}
            aria-label={label}
            aria-pressed={isTemporary}
            data-active={isTemporary || undefined}
            aria-disabled={isEnforced}
            aria-keyshortcuts={isEnforced ? undefined : ariaKey}
            className={cn(
              'size-9 shrink-0',

              isEnforced && 'cursor-not-allowed',
            )}
          >
            <HatGlasses className="icon-md" aria-hidden="true" />
          </Button>
        }
      />
    </div>
  );
}

/** Once the first message is sent the toggle retires, so the active mode still
 * needs a persistent, read-only cue in the header. `role="status"` carries the
 * mode change to assistive technology, which matters most below `md` where the
 * label is visually hidden and only the icon remains. */
export function TemporaryChatIndicator() {
  const localize = useLocalize();
  const { isActive } = useTemporaryChat();

  if (!isActive) {
    return null;
  }

  return (
    <Chip
      role="status"
      tone="neutral"
      size="theme"
      shape="theme"
      className="shrink-0"
      leading={<HatGlasses className="size-4 shrink-0" aria-hidden="true" />}
    >
      <span className="max-md:sr-only">{localize('com_ui_temporary')}</span>
    </Chip>
  );
}
