import { Button } from '@librechat/client';
import type { RunGrantView, ToolNeeds } from 'librechat-data-provider';
import type { ReactNode, RefObject } from 'react';
import type { TranslationKeys } from '~/hooks';
import { accessEnd, accessTime, hasGroup } from '~/components/MCP/access';
import { useAgentsMapContext } from '~/Providers/AgentsMapContext';
import { useChatContext } from '~/Providers/ChatContext';
import ToolNames from '~/components/MCP/ToolNames';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

interface ChatRows {
  latestMessageId?: string | null;
  getMessages?: () => Array<{ messageId: string; parentMessageId?: string | null }> | undefined;
}

/** Whether a turn the server started is still the latest: an older one is past acting on. */
export function isLatestTurn(chat: ChatRows | undefined | null, messageId: string): boolean {
  if (chat?.latestMessageId == null || chat.getMessages == null) return false;
  const { latestMessageId, getMessages } = chat;
  return (
    latestMessageId === messageId ||
    getMessages()?.find((message) => message.messageId === latestMessageId)?.parentMessageId ===
      messageId
  );
}

/** What a turn the server started ran without, and the buttons that allow it from the chat. */
export default function AccessNotice({
  says,
  ask,
  hasFailed,
  isBusy,
  continueText,
  onChoose,
  triggerRef,
  isBoxed = false,
  children,
}: {
  says: TranslationKeys;
  /** The tools its agent asked for, where the person can allow them. */
  ask?: {
    agentId: string;
    view: RunGrantView;
    missing: string[];
    why?: ToolNeeds['why'];
    who?: TranslationKeys;
    /** How many hours the access is wanted for. */
    wanted: number;
    onAllow: () => void;
  };
  hasFailed: boolean;
  isBusy: boolean;
  /** Offers to go on with the turn, in these words. */
  continueText?: TranslationKeys;
  onChoose?: () => void;
  triggerRef: RefObject<HTMLButtonElement>;
  /** Draws a box of its own, where no card around it has one. */
  isBoxed?: boolean;
  children?: ReactNode;
}) {
  const localize = useLocalize();
  const agents = useAgentsMapContext();
  const { ask: send, isSubmitting } = useChatContext();
  /** Sent beside the composer: what is typed or staged there stays for the user's own message. */
  const goOn = (text: TranslationKeys) =>
    send(
      { text: localize(text) },
      { overrideFiles: [], overrideQuotes: [], overrideManualSkills: [], overrideReasoning: null },
    );
  return (
    <div
      role="status"
      className={cn(
        'border-border-light text-text-secondary flex flex-wrap items-center justify-between gap-2 text-xs',
        isBoxed
          ? 'bg-surface-secondary mt-2 w-fit max-w-full min-w-0 self-end rounded-xl border px-3 py-2'
          : 'mt-1 border-t pt-2',
      )}
    >
      <p className="min-w-0 flex-1 basis-48">{localize(says)}</p>
      {ask && (
        <div className="flex w-full flex-col gap-2">
          {ask.why && (
            <p className="wrap-anywhere">
              {localize('com_ui_follow_why', {
                why: ask.why,
                agent: agents?.[ask.agentId]?.name ?? localize('com_ui_agent'),
              })}
            </p>
          )}
          <ToolNames whole items={ask.missing} tools={ask.view.tools} />
          <p>
            {ask.who && <>{localize('com_ui_access_who', { who: localize(ask.who) })} </>}
            {localize('com_ui_access_until', { time: accessTime(accessEnd(ask.view, ask.wanted)) })}
          </p>
        </div>
      )}
      {hasFailed && !isBusy && (
        <p role="alert" className="text-status-warning w-full">
          {localize('com_ui_events_error_grant')}
        </p>
      )}
      <div className="flex flex-wrap gap-2 empty:hidden">
        {ask && (
          <Button type="button" variant="outline" size="xs" disabled={isBusy} onClick={ask.onAllow}>
            {hasGroup(ask.missing, ask.view.tools)
              ? localize('com_ui_access_allow_these')
              : localize('com_ui_events_notice_allow', { count: ask.missing.length })}
          </Button>
        )}
        {children}
        {continueText && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={isSubmitting}
            onClick={() => goOn(continueText)}
          >
            {localize('com_ui_events_notice_continue')}
          </Button>
        )}
        {onChoose && (
          <Button ref={triggerRef} type="button" variant="outline" size="xs" onClick={onChoose}>
            {localize('com_ui_events_notice_choose')}
          </Button>
        )}
      </div>
    </div>
  );
}
