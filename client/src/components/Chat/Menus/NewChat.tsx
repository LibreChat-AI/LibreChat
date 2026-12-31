import { forwardRef } from 'react';
import { TooltipAnchor, SectionIcons, Button } from '@librechat/client';
import type { ComponentPropsWithoutRef } from 'react';
import { useShortcutAriaKey, useShortcutHint } from '~/hooks/useKeyboardShortcuts';
import useNewChat from '~/hooks/Conversations/useNewChat';
import { withBasePath } from '~/utils/redirect';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** DropdownPopup handles ordinary clicks. Leave modified links to the browser. */
export const NewChatLink = forwardRef<HTMLAnchorElement, ComponentPropsWithoutRef<'a'>>(
  function NewChatLink({ onClick, children, ...props }, ref) {
    const { handleNewChatClick } = useNewChat();
    return (
      <a
        {...props}
        href={withBasePath('/c/new')}
        ref={ref}
        onClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
          handleNewChatClick(event);
          onClick?.(event);
        }}
      >
        {children}
      </a>
    );
  },
);

/**
 * Header entry point for starting a new conversation. Renders as an anchor so
 * modified clicks still open `/c/new` in a new tab; `useNewChat` claims only
 * plain left clicks.
 */
export default function NewChat({ className }: { className?: string }) {
  const localize = useLocalize();
  const { handleNewChatClick } = useNewChat();
  const tooltipDescription = useShortcutHint('newChat', localize('com_ui_new_chat'));
  const ariaKey = useShortcutAriaKey('newChat');

  return (
    <TooltipAnchor
      description={tooltipDescription}
      render={
        <Button
          asChild
          size="icon"
          variant="header-action"
          className={cn('size-9 shrink-0', className)}
        >
          <a
            href={withBasePath('/c/new')}
            data-testid="header-new-chat-button"
            aria-label={localize('com_ui_new_chat')}
            aria-keyshortcuts={ariaKey}
            onClick={handleNewChatClick}
          >
            <SectionIcons.newChat className="size-4" aria-hidden="true" />
          </a>
        </Button>
      }
    />
  );
}
