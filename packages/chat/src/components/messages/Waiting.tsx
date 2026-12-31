import { ContentTypes } from 'librechat-data-provider';
import { Button, useLocalize } from '@librechat/client';
import { ShieldQuestion, MessageCircleQuestion } from 'lucide-react';
import type { TMessage } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { AnswerWaiting } from '../../react/messages/host';
import { buildApprovalPreviews } from '../../core/parts/approval';
import { previewTitle } from '../approval/Card';

/** The calls a run waits at have no result yet, and the card below says what they wait for. */
export function withoutWaitingCalls(content: TMessage['content']): TMessage['content'] {
  return content?.filter(
    (part) =>
      part?.type !== ContentTypes.TOOL_CALL ||
      part.tool_call == null ||
      ('output' in part.tool_call && Boolean(part.tool_call.output)),
  );
}

/** Says that a run waits for its owner, with the page where the owner answers. */
export default function Waiting({ payload, href }: AnswerWaiting): ReactNode {
  const localize = useLocalize();
  const isApproval = payload.type === 'tool_approval';
  const title = localize(isApproval ? 'com_ui_waiting_for_approval' : 'com_ui_waiting_for_answer');
  const Icon = isApproval ? ShieldQuestion : MessageCircleQuestion;
  const names = isApproval
    ? buildApprovalPreviews(payload.action_requests)
        .map((preview) => previewTitle(preview, localize))
        .join(', ')
    : '';
  return (
    <div
      role="status"
      className="border-border-light bg-surface-primary rounded-theme-surface my-2 flex max-w-xl flex-wrap items-center gap-3 border p-3"
    >
      <Icon className="text-text-secondary size-5 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="text-text-primary text-sm font-medium">{title}</div>
        {names && <div className="text-text-secondary truncate text-sm">{names}</div>}
      </div>
      <Button asChild size="sm">
        <a href={href} target="_blank" rel="noreferrer">
          {localize('com_ui_review')}
        </a>
      </Button>
    </div>
  );
}
