import { useRef, useEffect, useCallback, useState } from 'react';
import { useAtom } from 'jotai';
import { useForm } from 'react-hook-form';
import { Alert, Button } from '@librechat/client';
import { findRerunParent, readPluginRefusalError } from '@librechat/chat';
import { getReasoningStateKey, heldSendFamily } from '@librechat/chat/react';
import { useUpdateMessageMutation } from 'librechat-data-provider/react-query';
import { Container, PluginNotice, EditorSurface } from '@librechat/chat/components';
import type { PluginRefusal } from '@librechat/chat';
import type { TEditProps } from '~/common';
import { usePlaygroundMessageEdit } from '~/components/Chat/Playground/state';
import { useMessagePartsHost } from '~/Providers/MessagePartsHostContext';
import useGetAddedConvo from '~/hooks/Conversations/useGetAddedConvo';
import useReportLosses from '~/components/Update/useReportLosses';
import { isSubmittableMessage } from '~/utils';
import { useLocalize } from '~/hooks';
import EditFiles from './EditFiles';

const EditMessage = ({
  text,
  message,
  isSubmitting,
  ask,
  enterEdit,
  siblingIdx,
  setSiblingIdx,
}: TEditProps) => {
  const saveButtonRef = useRef<HTMLButtonElement | null>(null);
  const submitButtonRef = useRef<HTMLButtonElement | null>(null);
  const [saveError, setSaveError] = useState(false);
  const [saveRefusal, setSaveRefusal] = useState<PluginRefusal | null>(null);
  const { useChatDirection, useMessagesEditing } = useMessagePartsHost();
  const { conversation, getMessages, setMessages } = useMessagesEditing();

  const textAreaRef = useRef<HTMLTextAreaElement | null>(null);

  const { conversationId, parentMessageId, messageId } = message;
  /** Only a saved chat has a message to edit, so its id alone is the key. */
  const [heldSend, setHeldSend] = useAtom(heldSendFamily(getReasoningStateKey(conversationId, 0)));
  /** What was written here and kept back by a plugin; this editor opened again for it. */
  const held =
    heldSend?.refusal != null &&
    heldSend.retry.kind === 'edit' &&
    heldSend.retry.messageId === messageId
      ? { refusal: heldSend.refusal, draft: heldSend.retry.draft }
      : null;
  const [returned] = useState(held?.draft);
  /** Only a user turn's draft becomes the submission; an assistant turn's is discarded
   *  by the rerun (see `resubmitMessage`), so it must not be labelled as an update. */
  const isUserTurn = message.isCreatedByUser === true;
  /** A rerun replays the parent as the turn's user message, so a model turn with no
   *  user turn behind it — chained onto another model turn, or left at the root by an
   *  import — has none. The action is withheld rather than offered and silently
   *  refused, and Save still applies. */
  /** The files the rerun will carry. Removing one only shapes the new version of the turn: the
   *  message as it was keeps its files on its own branch, and nothing is deleted. */
  const [keptFiles, setKeptFiles] = useState(returned != null ? returned.files : message.files);
  const filesRemoved = isUserTurn && (keptFiles?.length ?? 0) < (message.files?.length ?? 0);
  const updateMessageMutation = useUpdateMessageMutation(conversationId ?? '');
  const localize = useLocalize();

  const chatDirection = useChatDirection();

  const getAddedConvo = useGetAddedConvo();

  const {
    register,
    watch,
    handleSubmit,
    setValue,
    formState: { isDirty, isValid },
  } = useForm({
    mode: 'onChange',
    defaultValues: {
      text: text ?? '',
    },
  });

  useEffect(() => {
    if (returned != null) {
      setValue('text', returned.text, { shouldDirty: true, shouldValidate: true });
    }
  }, [returned, setValue]);
  const close = useCallback(() => {
    setHeldSend((current) =>
      current?.retry.kind === 'edit' && current.retry.messageId === messageId ? null : current,
    );
    enterEdit(true);
  }, [enterEdit, messageId, setHeldSend]);

  useReportLosses({ text: isDirty });
  const playground = usePlaygroundMessageEdit(
    conversationId,
    isDirty || filesRemoved,
    updateMessageMutation.isLoading,
    enterEdit,
  );
  const canRerun =
    !playground && (isUserTurn || findRerunParent(getMessages(), parentMessageId) != null);
  useEffect(() => {
    const textArea = textAreaRef.current;
    if (textArea) {
      const length = textArea.value.length;
      textArea.focus();
      textArea.setSelectionRange(length, length);
    }
  }, []);

  /** `ask` refuses to send while another response is streaming and reports it by
   *  returning false. Closing the editor regardless would throw the draft away for
   *  a rerun that never started, so a refused send leaves the editor as it was. */
  const resubmitMessage = (data: { text: string }, sendUnchecked?: boolean) => {
    const submitted = ask(
      {
        text: data.text,
        parentMessageId,
        conversationId,
      },
      {
        overrideFiles: keptFiles ?? [],
        /** Pills on the edited user message stay visible after save-and-submit;
         *  carry the picks forward so the new turn primes the same skills
         *  instead of running unprimed. */
        overrideManualSkills: message.manualSkills ?? [],
        /** Carry the edited user message's quoted excerpts forward so the new
         *  turn sends the same referenced context the pills still show. */
        overrideQuotes: message.quotes ?? [],
        overrideReasoning: message.reasoningOverride ?? null,
        overrideImageEdit: message.imageEdit,
        addedConvo: getAddedConvo() || undefined,
        editOf: messageId,
        sendUnchecked,
      },
    );

    if (submitted === false) {
      return;
    }

    setSiblingIdx((siblingIdx ?? 0) - 1);
    enterEdit(true);
  };

  /** No draft reaches the submission: `editedContent` is index-addressed over a content
   *  array and this editor only opens on messages that have none, so a text edit has
   *  nothing to target. Rerunning an answer is therefore a plain regeneration, the same
   *  one the hover action sends, which is why the draft neither gates this nor is
   *  offered as an update. Deliberately NOT routed through `handleSubmit`: the field is
   *  required so Save cannot blank a response, and a response that is already empty (a
   *  cancellation before the first token) is exactly what needs rerunning. */
  const rerunResponse = () => {
    /** The same resolution the withheld button is gated on, so a rendered Rerun and
     *  the submission it runs cannot disagree about the turn being replayed. */
    const parentMessage = findRerunParent(getMessages(), parentMessageId);
    if (!parentMessage) {
      return;
    }
    const submitted = ask(
      { ...parentMessage },
      {
        isRegenerate: true,
        /** Name the response being regenerated. Without it the submission resolves the
         *  NEWEST answer for this turn, so rerunning an older sibling prunes the wrong
         *  subtree from the optimistic thread. */
        targetResponseMessageId: messageId,
        /** Replaying the parent user turn: keep its manual skills and quoted excerpts so
         *  the regenerated response is primed and given the same context as the first. */
        overrideManualSkills: parentMessage.manualSkills ?? [],
        overrideQuotes: parentMessage.quotes ?? [],
        overrideReasoning: parentMessage.reasoningOverride ?? null,
        addedConvo: getAddedConvo() || undefined,
      },
    );

    if (submitted === false) {
      return;
    }

    /** The new answer is a sibling of this one, not of the user turn `siblingIdx` walks,
     *  so the index stays put and the thread follows the appended child. */
    enterEdit(true);
  };

  const updateMessage = async (data: { text: string }, sendUnchecked?: boolean) => {
    setSaveError(false);
    setSaveRefusal(null);
    try {
      const { pluginContext } = await updateMessageMutation.mutateAsync({
        conversationId: conversationId ?? '',
        model: conversation?.model ?? 'gpt-3.5-turbo',
        text: data.text,
        messageId,
        sendUnchecked,
      });

      /** Read the thread after the request, not before it. An earlier turn stays
       *  editable while the newest answer streams, so a snapshot taken before the
       *  round trip is already behind by the time it would be written back, and
       *  writing it wholesale would drop every delta that landed in between. */
      const messages = getMessages();
      if (!messages) {
        close();
        return;
      }

      const isInMessages = messages.some(
        (currentMessage) => currentMessage.messageId === messageId,
      );
      if (!isInMessages) {
        message.text = data.text;
        message.privacyRevision = undefined;
        message.pluginContext = pluginContext ?? message.pluginContext;
      } else {
        setMessages(
          messages.map((msg) =>
            msg.messageId === messageId
              ? {
                  ...msg,
                  text: data.text,
                  privacyRevision: undefined,
                  ...(pluginContext && { pluginContext }),
                }
              : msg,
          ),
        );
      }

      close();
    } catch (error) {
      const refusal = readPluginRefusalError(error);
      setSaveRefusal(refusal);
      setSaveError(refusal == null);
    }
  };

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        submitButtonRef.current?.click();
      }
      if (e.key === 's' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        saveButtonRef.current?.click();
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    },
    [close],
  );

  const { ref, ...registerProps } = register('text', {
    /** Retained attachments make an otherwise empty edit submittable, matching
     *  the composer; `ask` replays them through `overrideFiles`. */
    required: (keptFiles?.length ?? 0) === 0,
    onChange: (e) => {
      setValue('text', e.target.value, { shouldDirty: true, shouldValidate: true });
    },
  });

  /** The footer carries one status line, reporting the most actionable unsaved state. */
  const getStatusMessage = () => {
    if (filesRemoved) {
      return localize('com_ui_edit_files_removed');
    }
    if (isDirty) {
      return localize(
        isUserTurn || !canRerun ? 'com_ui_unsaved_changes' : 'com_ui_rerun_discards_changes',
      );
    }
    return '';
  };

  /** A changed draft is checked against what it would send: removing the last file of a
   *  files-only message leaves nothing. A pristine one is the persisted message and is never
   *  gated, because the form's first validation pass has not settled right after mount. */
  const draftText = watch('text');
  const isDraftChanged = isDirty || filesRemoved;
  const isDraftSendable = isSubmittableMessage(draftText, keptFiles?.length ?? 0);
  const focusEditor = useCallback(() => textAreaRef.current?.focus(), []);
  const busy = isSubmitting || updateMessageMutation.isLoading;
  const removeFile = useCallback(
    (file: NonNullable<typeof keptFiles>[number]) =>
      setKeptFiles((current) => current?.filter((kept) => kept !== file)),
    [],
  );

  return (
    <Container message={message}>
      <EditorSurface
        label={localize('com_ui_edit_message')}
        localize={localize}
        header={
          <>
            {saveError && <Alert variant="error">{localize('com_ui_save_message_error')}</Alert>}
            {saveRefusal != null && (
              <PluginNotice
                saving
                refusal={saveRefusal}
                disabled={busy}
                outcome={localize('com_ui_plugin_save_here')}
                onRetry={handleSubmit((data) => updateMessage(data))}
                onSkip={handleSubmit((data) => updateMessage(data, true))}
              />
            )}
            {saveRefusal == null && held != null && (
              <PluginNotice
                refusal={held.refusal}
                disabled={busy}
                outcome={localize('com_ui_plugin_edit_here')}
                onRetry={handleSubmit((data) => resubmitMessage(data))}
                onSkip={handleSubmit((data) => resubmitMessage(data, true))}
              />
            )}
            {isUserTurn && (
              <EditFiles
                files={keptFiles ?? []}
                onRemove={removeFile}
                onEmpty={focusEditor}
                disabled={playground || isSubmitting || updateMessageMutation.isLoading}
              />
            )}
          </>
        }
        status={getStatusMessage()}
        fieldRef={(e) => {
          ref(e);
          textAreaRef.current = e;
        }}
        saveButtonRef={saveButtonRef}
        textarea={{
          ...registerProps,
          onKeyDown: handleKeyDown,
          dir: chatDirection,
          disabled: isSubmitting || updateMessageMutation.isLoading,
          'aria-keyshortcuts': canRerun
            ? 'Control+Enter Meta+Enter Control+S Meta+S Escape'
            : 'Control+S Meta+S Escape',
        }}
        saving={updateMessageMutation.isLoading}
        saveDisabled={
          isSubmitting || updateMessageMutation.isLoading || !isDirty || !isValid || filesRemoved
        }
        onCancel={close}
        onSave={handleSubmit((data) => updateMessage(data))}
        action={
          <>
            {/* A rerun with no edits is a first-class action, not a mistake: a cancelled
                or failed response, or a backend restarted on different parameters, has
                to be reissued byte-for-byte. Validity gates only an edited USER draft,
                which is the one that becomes the submission: a pristine draft is the
                persisted message, already submittable by construction, `isValid` is
                false for a tick after mount while the form's first validation pass
                settles, and an answer's draft is never sent at all. */}
            {canRerun && (
              <Button
                ref={submitButtonRef}
                size="sm"
                variant="submit"
                disabled={
                  isSubmitting ||
                  updateMessageMutation.isLoading ||
                  (isUserTurn && isDraftChanged && !isDraftSendable)
                }
                onClick={isUserTurn ? handleSubmit((data) => resubmitMessage(data)) : rerunResponse}
              >
                {isDraftChanged && isUserTurn
                  ? localize('com_ui_update_rerun')
                  : localize('com_ui_rerun')}
              </Button>
            )}{' '}
          </>
        }
      />
    </Container>
  );
};

export default EditMessage;
