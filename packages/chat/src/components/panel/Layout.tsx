import { Button, SectionIcons, TooltipAnchor, useLocalize } from '@librechat/client';
import type { ReactElement, ReactNode } from 'react';
import { usePanel } from './context';

/** The box the chat fills: the page's `main`, below whatever the host puts above it. It asks for the
 *  whole width, because a size container in a column that does not stretch it has none. */
export function ChatPanelMain({ children }: { children: ReactNode }): ReactElement {
  return (
    <main
      data-chat-panel=""
      className="@container relative flex min-h-0 w-full flex-1 flex-col overflow-hidden"
    >
      {children}
    </main>
  );
}

/** The band above the messages. */
export function ChatPanelHeader({ children }: { children: ReactNode }): ReactElement {
  return (
    /* A band of its own above the messages, not an overlay: scrolled rows never sit under it. */
    <header
      data-chat-panel-header=""
      className="bg-surface-canvas text-text-primary z-20 flex h-[3.25rem] w-full shrink-0 items-center gap-2 p-2 font-semibold"
    >
      {children}
    </header>
  );
}

/** Starts a new chat. */
export function ChatPanelNew(): ReactElement {
  const localize = useLocalize();
  const { link } = usePanel('ChatPanelNew');
  return (
    <TooltipAnchor
      description={localize('com_ui_new_chat')}
      render={
        <Button
          type="button"
          size="icon"
          variant="header-action"
          className="size-9 shrink-0"
          aria-label={localize('com_ui_new_chat')}
          onClick={() => link.open(null)}
        >
          <SectionIcons.newChat className="icon-md" aria-hidden="true" />
        </Button>
      }
    />
  );
}
