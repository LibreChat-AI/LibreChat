import { cn, Button, useLocalize } from '@librechat/client';
import {
  X,
  Check,
  Undo2,
  Pencil,
  ArrowLeft,
  ArrowUp,
  CheckCheck,
  MessageSquare,
} from 'lucide-react';
import type { ComponentType, KeyboardEvent, ReactElement, ReactNode } from 'react';
import type { TranslationKeys } from '@librechat/client';
import type { Agents } from 'librechat-data-provider';
import type { OneClickDecision } from './useDecision';
import ApproveMore from './ApproveMore';

type DecisionType = Agents.ToolApprovalDecisionType;

/** What was decided, as the row says it in place of its buttons. */
export const DECIDED: Record<
  DecisionType,
  { label: TranslationKeys; tone: string; Icon: ComponentType<{ className?: string }> }
> = {
  approve: { label: 'com_ui_approved', tone: 'text-status-success', Icon: Check },
  reject: { label: 'com_ui_rejected', tone: 'text-status-error', Icon: X },
  edit: { label: 'com_ui_approved', tone: 'text-status-success', Icon: Check },
  respond: { label: 'com_ui_answered', tone: 'text-text-secondary', Icon: MessageSquare },
};

/** A key that is still held from before must not decide. */
export const pressOnce = (event: KeyboardEvent): void => {
  if (event.repeat) event.preventDefault();
};

/** One row: the way out or the quieter action at its start, the way on at its end. Where they do not
 *  fit beside each other, what decides stays together on a line of its own. */
function Row({ children }: { children: ReactNode }): ReactElement {
  return (
    <div className="touch:gap-y-3 flex flex-wrap items-center justify-end gap-2">{children}</div>
  );
}

/** What a call that waits can be answered with. A choice the server does not allow is not there,
 *  and the others keep their places. */
export default function Actions({
  toolName,
  decision,
  describedBy,
  onRespond,
}: {
  toolName: string;
  decision: OneClickDecision;
  /** Has the answer written somewhere else than in the card. */
  onRespond?: () => void;
  /** Says why nothing can be pressed. */
  describedBy?: string;
}): ReactElement {
  const localize = useLocalize();
  const { allowed, canAlways, complete, decided, early, field, locked } = decision;

  if (decided != null) {
    const always = decided.decision === 'approve' && decided.scope === 'session';
    const { label, tone, Icon } = DECIDED[decided.decision];
    const Mark = always ? CheckCheck : Icon;
    return (
      <div className="flex items-center gap-2">
        <Mark className={cn('size-4 shrink-0', tone)} aria-hidden="true" />
        <p className="text-text-primary min-w-0 flex-1 text-xs wrap-anywhere whitespace-pre-wrap">
          <span className="font-medium">{localize(always ? 'com_ui_approve_always' : label)}</span>
          {decided.decision === 'respond' && (
            <span className="text-text-secondary"> {decided.responseText}</span>
          )}
        </p>
        <Button
          size="compact-touch"
          variant="outline-tray"
          disabled={locked}
          data-decision="undo"
          onKeyDown={pressOnce}
          onClick={decision.undo}
        >
          <Undo2 className="size-3.5" aria-hidden="true" />
          {localize('com_ui_undo')}
        </Button>
      </div>
    );
  }

  if (field != null) {
    return (
      <Row>
        <Button
          size="compact-touch"
          variant="outline-tray"
          className="me-auto"
          disabled={locked}
          onClick={decision.close}
        >
          <ArrowLeft className="size-3.5 rtl:rotate-180" aria-hidden="true" />
          {localize('com_ui_back')}
        </Button>
        <Button
          size="compact-touch"
          variant="submit"
          disabled={!complete || locked || early}
          onKeyDown={pressOnce}
          onClick={decision.send}
        >
          {field === 'edit' ? (
            <Check className="size-3.5" aria-hidden="true" />
          ) : (
            <ArrowUp className="size-3.5" aria-hidden="true" />
          )}
          {localize(field === 'edit' ? 'com_ui_approve' : 'com_ui_tool_input_send')}
        </Button>
      </Row>
    );
  }

  const canApprove = allowed.has('approve');
  const canEdit = allowed.has('edit');
  const splits = canApprove && (canEdit || canAlways);
  return (
    <Row>
      {allowed.has('respond') && (
        <Button
          size="compact-touch"
          variant="outline-tray"
          className="me-auto"
          disabled={locked}
          aria-describedby={describedBy}
          data-decision="respond"
          onClick={onRespond ?? (() => decision.open('respond'))}
        >
          <MessageSquare className="size-3.5" aria-hidden="true" />
          {localize('com_ui_respond')}
        </Button>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {canEdit && !canApprove && (
          <Button
            size="compact-touch"
            variant="outline-tray"
            disabled={locked}
            aria-describedby={describedBy}
            data-decision="edit"
            onClick={() => decision.open('edit')}
          >
            <Pencil className="size-3.5" aria-hidden="true" />
            {localize('com_ui_edit_first')}
          </Button>
        )}
        {allowed.has('reject') && (
          <Button
            size="compact-touch"
            variant="destructive"
            disabled={locked || early}
            aria-describedby={describedBy}
            data-decision="reject"
            onKeyDown={pressOnce}
            onClick={() => decision.decide('reject')}
          >
            <X className="size-3.5" aria-hidden="true" />
            {localize('com_ui_reject')}
          </Button>
        )}
        {canApprove && (
          <span className="flex">
            <Button
              size="compact-touch"
              variant="submit"
              shape={splits ? 'split-start' : 'default'}
              disabled={locked || early}
              aria-describedby={describedBy}
              data-decision="approve"
              onKeyDown={pressOnce}
              onClick={() => decision.decide('approve')}
            >
              <Check className="size-3.5" aria-hidden="true" />
              {localize('com_ui_approve')}
            </Button>
            {splits && (
              <ApproveMore
                toolName={toolName}
                disabled={locked || early}
                always={canAlways}
                unavailable={decision.unavailable}
                onAlways={() => decision.decide('approve', true)}
                onEdit={canEdit ? () => decision.open('edit') : undefined}
              />
            )}
          </span>
        )}
      </div>
    </Row>
  );
}
