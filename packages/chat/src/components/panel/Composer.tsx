import { useLocalize } from '@librechat/client';
import { Constants } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import type { ChatMentionSource } from '../../react/mentions';
import { ChatComposer } from '../composer/ChatComposer';
import { usePanel, useThread } from './context';
import { causeIn, erred } from '../pane/send';
import { PaneBand } from '../pane/ChatPane';

export type ChatPanelComposerProps = {
  /** Enter sends and Shift+Enter breaks the line. On by default. */
  enterToSend?: boolean;
  /**
   * What an `@` typed anywhere in the message offers, such as the host's own records. Keep the array's
   * sources the same objects from render to render. Without sources, `@` is ordinary text.
   */
  mentions?: readonly ChatMentionSource[];
  /**
   * A hint shown while the field is empty, in the reader's language. None by default. Assistive
   * technology still names the field as the message input.
   */
  placeholder?: string;
};

/** Where the reader writes: it sends under the end of the visible branch, and stops a reply. */
export function ChatPanelComposer({
  enterToSend,
  mentions,
  placeholder,
}: ChatPanelComposerProps): ReactElement {
  const localize = useLocalize();
  const { link, view, refresh } = usePanel('ChatPanelComposer');
  const { landing, tail, submit, stop, recovering } = useThread('ChatPanelComposer');
  const { targetStatus } = view.snapshot;
  return (
    <PaneBand isLanding={landing}>
      <div className="mx-auto w-full px-3 pb-4 sm:max-w-[min(48rem,100cqw_-_2rem)] sm:px-2 xl:max-w-[min(56rem,100cqw_-_2rem)]">
        {targetStatus === 'unavailable' && (
          <p role="status" className="text-text-secondary px-3 pb-2 text-sm">
            {localize('com_ui_trace_agent_unavailable')}
          </p>
        )}
        <ChatComposer
          draft={link.draft}
          focus={view.focus}
          onFocused={link.focused}
          enterToSend={enterToSend}
          mentions={mentions}
          placeholder={placeholder}
          ready={submit != null && targetStatus === 'ready' && !recovering}
          onStop={recovering ? stop : undefined}
          onSend={async (text) => {
            if (!submit) return false;
            const result = await submit(text, tail ?? Constants.NO_PARENT);
            const accepted = !erred(result);
            if (accepted) refresh();
            return { accepted, cause: causeIn(result) };
          }}
        />
      </div>
    </PaneBand>
  );
}
