import { useStore } from 'jotai';
import * as Ariakit from '@ariakit/react';
import { QueryKeys } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import { TooltipAnchor, useMenuEscape, useToastContext } from '@librechat/client';
import { hasConcreteConversationId, isInitialNewConversation } from '@librechat/chat';
import { Check, ChevronDown, FilePen, FileQuestionMark, FileTerminal } from 'lucide-react';
import {
  activeGenerationCreatedAtByConvoId,
  submissionByIndex,
  runApprovalFamily,
  settleApprovalPickAtom,
} from '@librechat/chat/react';
import type { TConversation, CodeApprovalMode, CodeEnvironmentMode } from 'librechat-data-provider';
import type { LucideIcon } from 'lucide-react';
import type { SetterOrUpdater } from 'recoil';
import type { TranslationKeys } from '~/hooks';
import { chipClasses, chipMenuClasses, chipMenuItemClasses, chipMenuHeadingClasses } from './chip';
import { useCodeApprovalModePreference } from '~/hooks/Agents/codeApprovalPreference';
import { pickDraftApproval, recordSavedApproval } from '~/utils/draftApproval';
import { getNewConversationDraftToken } from '~/utils/drafts';
import { useCodeApprovalModeMutation } from '~/data-provider';
import { useCodeApprovalMode, useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** The modes answer one question — what may happen to the workspace without the
 *  reader — so they share the document glyph and differ only in what is drawn on
 *  it, escalating with what each mode permits: a question the reader answers, a
 *  pen for writes that need no answer, a prompt for commands that need none
 *  either. The shield stays with the pending review button, which sits in this
 *  same row. */
const modeOptions: Record<
  CodeApprovalMode,
  { icon: LucideIcon; label: TranslationKeys; description: TranslationKeys }
> = {
  ask: {
    icon: FileQuestionMark,
    label: 'com_ui_code_approval_ask',
    description: 'com_ui_code_approval_ask_description',
  },
  acceptEdits: {
    icon: FilePen,
    label: 'com_ui_code_approval_accept_edits',
    description: 'com_ui_code_approval_accept_edits_description',
  },
  fullAccess: {
    icon: FileTerminal,
    label: 'com_ui_code_approval_full_access',
    description: 'com_ui_code_approval_full_access_description',
  },
};

export default function CodeApprovalMenu({
  conversation,
  index = 0,
  addedConversation,
  codeEnvironmentMode,
  setConversation,
  disabled,
}: {
  conversation: TConversation | null;
  index?: number;
  addedConversation?: TConversation | null;
  /** The workspace mode the composer resolved for the next turn. */
  codeEnvironmentMode?: CodeEnvironmentMode;
  setConversation: SetterOrUpdater<TConversation | null>;
  disabled: boolean;
}) {
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const jotai = useStore();
  const draftToken = getNewConversationDraftToken(index);
  const { available, modes, selected } = useCodeApprovalMode(
    conversation,
    addedConversation,
    codeEnvironmentMode,
  );
  const preference = useCodeApprovalModePreference();
  const { showToast } = useToastContext();
  const { mutate: saveMode } = useCodeApprovalModeMutation({
    onError: (error) => {
      /** A chat whose first save has not landed yet keeps the pick for its next message. */
      if ((error as { response?: { status?: number } })?.response?.status === 404) return;
      showToast({ message: localize('com_ui_code_approval_mode_save_error'), status: 'error' });
    },
    onSuccess: (_data, pick) => jotai.set(settleApprovalPickAtom, pick),
  });
  const menuStore = Ariakit.useMenuStore({ focusLoop: true, placement: 'top-start' });
  const isOpen = menuStore.useState('open');
  const handleEscape = useMenuEscape(menuStore);

  if (!available || selected == null) {
    return null;
  }

  const selectMode = (mode: CodeApprovalMode) => {
    if (!modes.includes(mode)) return;
    const record = conversation;
    const id = record?.conversationId;
    const draft = !hasConcreteConversationId(id);
    if (draft && draftToken !== getNewConversationDraftToken(index)) return;

    const submission = draft ? jotai.get(submissionByIndex(index)) : null;
    const assigned =
      submission?.conversation && isInitialNewConversation(submission)
        ? pickDraftApproval(queryClient, submission, mode)
        : undefined;
    preference.remember(mode);
    setConversation((current) =>
      current == null ||
      (draft && current.conversationId !== id && current.conversationId !== assigned)
        ? current
        : { ...current, codeApprovalMode: mode },
    );
    /** Stored on the server at once, so a response already running follows the pick. */
    if (draft) {
      if (assigned != null) saveMode({ conversationId: assigned, mode });
      return;
    }
    if (record == null || id == null) return;
    const generationCreatedAt = jotai.get(activeGenerationCreatedAtByConvoId(id)) ?? undefined;
    const pick = { conversationId: id, mode, generationCreatedAt };
    jotai.set(runApprovalFamily(id), { pick });
    recordSavedApproval(queryClient, id, mode, generationCreatedAt);
    queryClient.setQueryData<TConversation>([QueryKeys.conversation, id], (cached) => ({
      ...(cached ?? record),
      codeApprovalMode: mode,
    }));
    saveMode(pick);
  };

  const SelectedIcon = modeOptions[selected].icon;

  return (
    <Ariakit.MenuProvider store={menuStore}>
      <TooltipAnchor
        description={localize('com_ui_code_approval_mode')}
        /** `disabled` here would mark the open chip itself `aria-disabled`; only the hover
         *  tooltip has to stand down while the menu covers it. */
        showOnHover={!isOpen}
        render={
          <Ariakit.MenuButton
            disabled={disabled}
            data-testid="code-approval-mode"
            aria-label={`${localize('com_ui_code_approval_mode')}: ${localize(
              modeOptions[selected].label,
            )}`}
            className={cn(
              chipClasses,
              isOpen && 'bg-surface-hover',
              disabled && 'cursor-not-allowed opacity-50',
            )}
          />
        }
      >
        <SelectedIcon className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
        <span className="max-w-[12rem] min-w-0 truncate">
          {localize(modeOptions[selected].label)}
        </span>
        <ChevronDown
          className={cn(
            'text-text-secondary size-3 shrink-0 transition-transform',
            isOpen && 'rotate-180',
          )}
          aria-hidden="true"
        />
      </TooltipAnchor>
      <Ariakit.Menu
        portal={true}
        gutter={8}
        unmountOnHide={true}
        hideOnEscape={handleEscape}
        className={chipMenuClasses}
      >
        {/* Names the menu without adding an `h1` to the page outline. */}
        <Ariakit.MenuHeading render={<div />} className={chipMenuHeadingClasses}>
          {localize('com_ui_code_approval_mode')}
        </Ariakit.MenuHeading>
        {modes.map((mode) => {
          const { icon: Icon, label, description } = modeOptions[mode];
          const isSelected = mode === selected;
          return (
            <Ariakit.MenuItemRadio
              key={mode}
              name="codeApprovalMode"
              value={mode}
              checked={isSelected}
              hideOnClick={true}
              onChange={() => selectMode(mode)}
              className={cn(chipMenuItemClasses(isSelected), 'items-start')}
            >
              <Icon className="text-text-secondary mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <div className="min-w-0 flex-1 text-start">
                <div className="text-text-primary text-sm font-medium">{localize(label)}</div>
                <p className="text-text-secondary text-xs">{localize(description)}</p>
              </div>
              {isSelected && (
                <Check className="text-text-primary mt-0.5 size-4 shrink-0" aria-hidden="true" />
              )}
            </Ariakit.MenuItemRadio>
          );
        })}
      </Ariakit.Menu>
    </Ariakit.MenuProvider>
  );
}
