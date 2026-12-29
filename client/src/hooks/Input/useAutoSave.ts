import { useState, useEffect, useMemo, useCallback, useRef, useLayoutEffect } from 'react';
import debounce from 'lodash/debounce';
import { useSetRecoilState } from 'recoil';
import { Constants, request } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import type { SetterOrUpdater } from 'recoil';
import type { PendingTextAttachmentDraft } from '~/utils';
import type { ExtendedFile } from '~/common';
import {
  applyPendingPastesToDraft,
  captureComposerDraft,
  clearDraft,
  clearAllDrafts,
  setComposerContextDraft,
  getDraft,
  getFilesDraft,
  getNewConversationDraftId,
  getPendingDraftId,
  isAskAnswerDraftId,
  isFilesDraftOwnedByThisTab,
  isNewConversationDraftId,
  isPendingDraftId,
  isUnstoredDraft,
  keepDraft,
  mayClearComposerDrafts,
  mayWriteComposerText,
  migrateFilesDraft,
  migrateTextDraft,
  publishTabAttachmentIds,
  registerComposerDraft,
  subscribeDraftOwnership,
  setDraft,
  setFilesDraft,
} from '~/utils';
import {
  completeFileSearchUpload,
  hasPendingFileSearchUpload,
  canRestoreFileSearchUpload,
  cancelFileSearchUpload,
} from '~/hooks/Files/search';
import { isPastedTextFileMarked, markPastedTextFile } from '~/utils/files';
import { hasInFlightUpload } from '~/hooks/Files/useFileHandling';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import { ephemeralAgentByConvoId } from '~/store';
import { useChatFormContext } from '~/Providers';
import { useGetFiles } from '~/data-provider';

export const useAutoSave = ({
  index = 0,
  isSubmitting,
  conversationId: _conversationId,
  draftId,
  hasField = true,
  textAreaRef,
  setFiles,
  files,
}: {
  index?: number;
  isSubmitting?: boolean;
  conversationId?: string | null;
  /** Explicit draft-key override: wins over the conversation id AND the
   *  PENDING_CONVO redirect. Set while an `ask_user_question` pause turns the
   *  composer into the answer box: the answer phase drafts under its own key,
   *  and the key change itself drives the save/restore swap below, so the
   *  conversation draft is stashed on entry and restored when the question
   *  resolves. */
  draftId?: string | null;
  /** Whether the composer has drawn its text field. A cold load shows a placeholder until the
   *  chat's endpoint is known, and the field that replaces it still has to be listened to. */
  hasField?: boolean;
  textAreaRef?: React.RefObject<HTMLTextAreaElement>;
  files: Map<string, ExtendedFile>;
  setFiles: SetterOrUpdater<Map<string, ExtendedFile>>;
}) => {
  // setting for auto-save
  const { setValue } = useChatFormContext();
  const { saveDrafts, isTemporary } = useChatSettings();
  /** The setting describes main chat alone; a side chat may be saved while main chat is not. */
  const temporary = index === 0 && isTemporary;
  const setEphemeralAgent = useSetRecoilState(
    ephemeralAgentByConvoId(_conversationId ?? Constants.NEW_CONVO),
  );
  const pendingDraftId = getPendingDraftId(index);
  const conversationDraftId =
    _conversationId === Constants.NEW_CONVO ? getNewConversationDraftId(index) : _conversationId;
  const conversationId = draftId ?? (isSubmitting ? pendingDraftId : conversationDraftId);

  const [currentDraft, setCurrentDraft] = useState<{
    id: string;
    conversationId: string;
  } | null>(null);
  const currentConversationId = currentDraft?.id ?? null;
  const fileIds = useMemo(() => Array.from(files.keys()), [files]);
  const { data: fileList } = useGetFiles<TFile[]>();
  const restoringFileIds = useRef<{ id: string; ids: Set<string> } | null>(null);
  const filesRef = useRef(files);
  filesRef.current = files;
  const preservedTextRef = useRef<{ id: string; text: string } | null>(null);
  /** By draft id, the words the field held when a run started under them, which that draft holds a
   * copy of until its chat is shown without a run. `left` once another chat was shown: the field
   * was refilled since, maybe without them. */
  const carriedRef = useRef(new Map<string, { text: string; left: boolean }>());
  const readTextToSave = useCallback(
    (id: string, field = textAreaRef?.current) =>
      preservedTextRef.current?.id === id ? preservedTextRef.current.text : (field?.value ?? ''),
    [textAreaRef],
  );

  /** Publishes what this composer holds so cleanup running in another tab can see it. Not gated
   * on `saveDrafts`: with draft saving off nothing is persisted at all, which is exactly when a
   * reattached file would otherwise look like nobody's and be deleted by a retry elsewhere. */
  useEffect(() => {
    /** Every identity, not just the map key: a restored upload is keyed by its temporary id while
     * the value carries the server one, and a retained deletion in another tab names whichever of
     * those it recorded. Publishing one alias would leave the chip unprotected under the other. */
    const identities = new Set<string>();
    files.forEach((file, key) => {
      identities.add(key);
      if (file.file_id != null && file.file_id !== '') {
        identities.add(file.file_id);
      }
      if (file.temp_file_id != null && file.temp_file_id !== '') {
        identities.add(file.temp_file_id);
      }
    });
    publishTabAttachmentIds(index, Array.from(identities));
  }, [index, files]);

  const restoreFiles = useCallback(
    (id: string): PendingTextAttachmentDraft[] => {
      const filesDraft = getFilesDraft(id);

      /** Restoring adds what the draft holds; it never clears. The conversation
       * swap below owns that, and does it explicitly before calling here — while
       * the file-cache path runs on every `QueryKeys.files` write (an upload
       * landing, an SSE attachment during a run), where an empty draft means the
       * write has not caught up yet, not that the user has no attachments. */
      if (
        !isFilesDraftOwnedByThisTab(filesDraft) ||
        filesDraft.fileIds.length === 0 ||
        fileList == null
      ) {
        return [];
      }

      const ownsDraft = captureComposerDraft(index, _conversationId ?? Constants.NEW_CONVO);
      const ownerId = ownsDraft.conversationId();
      const activeFileIds = new Set(filesRef.current.keys());
      const rejectedFileIds: string[] = [];
      const fileIdsToKeep: string[] = [];
      const pendingPastes = { ...filesDraft.pendingPastes };
      const pastedTextIds = [...(filesDraft.pastedTextIds ?? [])];
      const pastesToRecover: PendingTextAttachmentDraft[] = [];

      // Retrieve files stored in localStorage from files in fileList and set them to `setFiles`
      // If a file is found with `temp_file_id`, use `temp_file_id` as a key in `setFiles`
      const filesById = new Map<string, TFile>();
      const filesByTempId = new Map<string, TFile>();
      for (const f of fileList) {
        if (!filesById.has(f.file_id)) {
          filesById.set(f.file_id, f);
        }
        if (f.temp_file_id != null && !filesByTempId.has(f.temp_file_id)) {
          filesByTempId.set(f.temp_file_id, f);
        }
      }
      filesDraft.fileIds.forEach((fileId) => {
        if (!canRestoreFileSearchUpload(fileId, ownerId)) {
          rejectedFileIds.push(fileId);
          delete pendingPastes[fileId];
          return;
        }
        const fileData = filesById.get(fileId);
        const tempFileData = filesByTempId.get(fileId);
        const { fileToRecover, fileIdToRecover } = fileData
          ? { fileToRecover: fileData, fileIdToRecover: fileId }
          : {
              fileToRecover: tempFileData,
              fileIdToRecover: (tempFileData?.temp_file_id ?? '') || fileId,
            };

        if (fileToRecover) {
          if (
            fileToRecover.embedded === true &&
            completeFileSearchUpload(
              fileToRecover.temp_file_id || fileIdToRecover,
              _conversationId ?? Constants.NEW_CONVO,
            )
          ) {
            setEphemeralAgent((previous) => ({ ...previous, file_search: true }));
          }
          fileIdsToKeep.push(fileId);
          if (pendingPastes[fileId] != null && !pastedTextIds.includes(fileId)) {
            /** Consuming the paste record here, so its id moves to the persistent provenance
             * list: the text is no longer kept, but the chip must stay recognizable as a paste. */
            pastedTextIds.push(fileId);
          }
          if (pastedTextIds.includes(fileId)) {
            markPastedTextFile(fileToRecover.file_id);
          }
          delete pendingPastes[fileId];
          if (!filesRef.current.has(fileIdToRecover)) {
            if (restoringFileIds.current?.id !== id)
              restoringFileIds.current = { id, ids: new Set() };
            restoringFileIds.current.ids.add(fileIdToRecover);
          }
          setFiles((currentFiles) => {
            if (!ownsDraft()) return currentFiles;
            /** The same entry may still be live in the composer — this path also
             * runs when the upload that created it writes the file cache. Layer
             * the persisted record over it instead of replacing it: the local
             * `File`, the blob preview the chip renders from, and the tool
             * resource the upload was staged under exist nowhere on the server
             * record, and `attached` decides whether removing the chip also
             * deletes the file, which a composer-owned upload still needs. */
            const live = currentFiles.get(fileIdToRecover);
            const restored = {
              ...live,
              ...fileToRecover,
              textPreview:
                live?.textPreview ?? fileToRecover.textPreview ?? filesDraft.textPreviews?.[fileId],
              preview: live?.preview ?? fileToRecover.preview,
              progress: 1,
              attached: live ? (live.attached ?? false) : true,
              size: fileToRecover.bytes,
            };
            let unchanged = live != null;
            if (live) {
              for (const key in restored) {
                if (!Object.is(Reflect.get(live, key), Reflect.get(restored, key))) {
                  unchanged = false;
                  break;
                }
              }
            }
            if (unchanged) {
              return currentFiles;
            }
            const updatedFiles = new Map(currentFiles);
            updatedFiles.set(fileIdToRecover, restored);
            return updatedFiles;
          });
          return;
        }

        const pendingPaste = pendingPastes[fileId];
        if (pendingPaste && !activeFileIds.has(fileId) && !hasInFlightUpload(fileId)) {
          pastesToRecover.push(pendingPaste);
          delete pendingPastes[fileId];
          return;
        }

        fileIdsToKeep.push(fileId);
      });

      const keptIdentities = new Set([...fileIdsToKeep, ...Object.keys(pendingPastes)]);
      setFilesDraft(id, {
        fileIds: fileIdsToKeep,
        pastedTextIds: pastedTextIds.filter((pastedId) => keptIdentities.has(pastedId)),
        pendingPastes,
      });
      rejectedFileIds.forEach(cancelFileSearchUpload);
      return pastesToRecover;
    },
    [index, fileList, setFiles, _conversationId, setEphemeralAgent],
  );

  const restoreText = useCallback(
    (id: string, pendingPastes: PendingTextAttachmentDraft[] = []) => {
      const draftText = applyPendingPastesToDraft(getDraft(id) ?? '', pendingPastes);

      if (pendingPastes.length > 0) {
        /* The paste records these words came from are already gone. */
        keepDraft({ id, value: draftText });
      }
      setValue('text', draftText);
    },
    [setValue],
  );

  const saveText = useCallback(
    (id: string) => {
      if (!textAreaRef?.current) {
        return;
      }
      const text = readTextToSave(id);
      if (text === '') {
        clearDraft(id);
      } else if (!temporary) {
        setDraft({ id, value: text });
      }
    },
    [textAreaRef, readTextToSave, temporary],
  );
  /** The key this composer reads and writes right now. It is the conversation, except while the
   * switch effect has parked storage on the pending key because the destination is not writable.
   * `currentConversationId` alone will not do: it lags `conversationId` by a render on every
   * transition, so keying off it restored the previous conversation's draft into the composer,
   * which after a send put the just-sent attachment straight back as a chip. */
  const activeStorageId =
    currentConversationId === pendingDraftId && !isAskAnswerDraftId(conversationId)
      ? pendingDraftId
      : conversationId;
  const composerHostRef = useRef({});
  const composerRoute = window.location.pathname + window.location.search;
  /** Re-registering releases the scope and claims it again. Doing both during layout means no
   * passive effect of the same commit reads the released scope: the upload hooks' ownership check
   * would take it for a departed composer and remove an attachment that is still uploading. */
  useLayoutEffect(() => {
    if (!activeStorageId) return;
    return registerComposerDraft(
      index,
      _conversationId ?? Constants.NEW_CONVO,
      activeStorageId,
      composerHostRef.current,
    );
  }, [index, _conversationId, activeStorageId, composerRoute]);

  /** Snapshot before a URL prompt replaces text; user input resumes normal persistence. */
  const preserveText = useCallback(() => {
    if (!saveDrafts || !activeStorageId || !textAreaRef?.current) {
      return;
    }
    if (preservedTextRef.current?.id === activeStorageId) {
      return;
    }
    preservedTextRef.current = { id: activeStorageId, text: textAreaRef.current.value };
    saveText(activeStorageId);
  }, [saveDrafts, activeStorageId, textAreaRef, saveText]);

  /** A retained replacement becomes its destination draft, not the departing source draft. */
  const settleText = useCallback(
    (text: string, targetConversationId: string | null | undefined = _conversationId) => {
      let id = targetConversationId;
      if (targetConversationId === _conversationId) {
        id = activeStorageId;
      } else if (targetConversationId === Constants.NEW_CONVO) {
        id = getNewConversationDraftId(index);
      }
      if (!saveDrafts || !id || (temporary && text !== '') || !mayClearComposerDrafts(id)) {
        return;
      }
      if (preservedTextRef.current?.id === id) {
        preservedTextRef.current = null;
      }
      setDraft({ id, value: text });
    },
    [saveDrafts, activeStorageId, _conversationId, index, temporary],
  );

  /** Whether a reload brings these words and files back. Read from what is stored: the setting, a
   * temporary chat, another tab's claim and words put in by code all end up there or do not. */
  const isStored = useCallback(
    (text: string, attached: Map<string, ExtendedFile>) => {
      if (!saveDrafts || !activeStorageId) {
        return { text: false, files: false };
      }
      const draft = getFilesDraft(activeStorageId);
      const owned = isFilesDraftOwnedByThisTab(draft);
      return {
        text: getDraft(activeStorageId) === text && !isUnstoredDraft(activeStorageId),
        files: Array.from(attached).every(
          ([id, file]) =>
            owned &&
            (draft.pendingPastes[id] != null || (draft.fileIds.includes(id) && file.progress >= 1)),
        ),
      };
    },
    [saveDrafts, activeStorageId],
  );

  /** Only autosave knows whether a foreign tab kept this composer on the
   * pending key. Submission consumes that actual key under its ownership guard. */
  const consumeDraft = useCallback(() => {
    if (!activeStorageId) {
      return;
    }
    clearAllDrafts(activeStorageId);
    if (conversationDraftId && conversationDraftId !== activeStorageId) {
      setComposerContextDraft(conversationDraftId, {});
    }
    if (activeStorageId !== pendingDraftId) {
      return;
    }
    /* A run that started under words still in the field left their copy under the conversation's
     * own key, which would bring them back as unsent once the run ends. */
    const own = conversationDraftId ?? '';
    const saved = getDraft(own) ?? '';
    const sent = textAreaRef?.current?.value ?? '';
    const copy = carriedRef.current.get(own);
    /* Edited or not, what goes out of a chat that was never left is the carried words. After a
     * visit elsewhere they have to still begin with them, or an unsent draft would be taken. */
    if (
      saved !== '' &&
      (saved === sent || (saved === copy?.text && (!copy.left || sent.startsWith(saved))))
    ) {
      setDraft({ id: own, value: '' });
    }
  }, [activeStorageId, pendingDraftId, conversationDraftId, textAreaRef]);
  useEffect(() => {
    // This useEffect is responsible for setting up and cleaning up the auto-save functionality
    // for the text area input. It saves the text to localStorage with a debounce to prevent
    // excessive writes.
    const draftStorageId = activeStorageId;
    if (!saveDrafts || !hasField || draftStorageId == null || draftStorageId === '') {
      return;
    }

    const textArea = textAreaRef?.current;
    const sessionGeneration = request.getAuthGeneration();

    /** Saves the composer's value AT FLUSH TIME rather than the value captured
     * when the event fired. A during-run steer/queue consumes the text and
     * clears the composer programmatically, so a write still in flight would
     * otherwise land after the submit and restore the just-sent text. A temporary
     * chat's words are not kept, but emptying one still clears an earlier record. */
    const saveLatest = () => {
      if (request.getAuthGeneration() !== sessionGeneration) {
        return;
      }
      /** A composer going away has its ref detached before this flushes: the field it listened
       * to still holds the words, and reading none would remove the draft. */
      const value = readTextToSave(draftStorageId, textAreaRef?.current ?? textArea);
      if (temporary && value !== '') {
        return;
      }
      setDraft({ id: draftStorageId, value });
    };

    /** Use shorter debounce for saving text (25ms) to capture rapid typing */
    const handleInputFast = debounce(saveLatest, 25);

    /** Use longer debounce for clearing empty values (850ms) to prevent accidental clearing */
    const handleInputSlow = debounce(saveLatest, 850);

    const eventListener = (e: Event) => {
      const target = e.target as HTMLTextAreaElement;
      const value = target.value;
      if (preservedTextRef.current?.id === draftStorageId) {
        preservedTextRef.current = null;
      }

      /** Cancel any pending operations to avoid conflicts */
      handleInputFast.cancel();
      handleInputSlow.cancel();

      /** If empty, use long delay to prevent accidental clearing
       * Otherwise use short delay to capture rapid typing */
      if (value === '') {
        handleInputSlow();
      } else {
        handleInputFast();
      }
    };

    if (textArea) {
      textArea.addEventListener('input', eventListener);
    }

    const flush = () => {
      if (request.getAuthGeneration() !== sessionGeneration) {
        handleInputFast.cancel();
        handleInputSlow.cancel();
        return;
      }
      handleInputFast.flush();
      handleInputSlow.flush();
    };
    /** A reload discards the page without unmounting it, so the cleanup below never runs. */
    window.addEventListener('pagehide', flush);

    return () => {
      window.removeEventListener('pagehide', flush);
      if (textArea) {
        textArea.removeEventListener('input', eventListener);
      }
      /** Land the write instead of dropping it. This runs whenever the draft key changes and when
       * the composer goes away, and a keystroke inside the debounce window has nothing else to
       * persist it: cancelling here is what tore the end off a message being typed as a run
       * finished, since the key moves from PENDING to the conversation at that moment and the
       * record left behind was one flush old. Flushing is safe for the case the cancel was
       * protecting — `saveLatest` reads the composer at flush time, so a steer that consumed the
       * text and emptied the composer flushes the emptiness, not the message it just sent. */
      flush();
    };
  }, [activeStorageId, saveDrafts, temporary, hasField, textAreaRef, readTextToSave]);

  const prevConversationIdRef = useRef<string | null>(null);
  const pendingDestinationRef = useRef<string | null>(null);
  // Pending provenance outlives the displayed draft during unrelated visits.
  const pendingOwnerRef = useRef<string | null>(null);
  const [ownershipVersion, setOwnershipVersion] = useState(0);

  useEffect(() => {
    // This useEffect is responsible for saving the current conversation's draft and
    // restoring the new conversation's draft when switching between conversations.
    // It handles both text and file drafts, ensuring that the user's input is preserved
    // across different conversations.

    carriedRef.current.forEach((copy, id) => {
      if (id !== conversationDraftId) {
        copy.left = true;
      }
    });
    if (!saveDrafts || conversationId == null || conversationId === '') {
      return;
    }
    const ownerId = _conversationId ?? Constants.NEW_CONVO;
    if (
      conversationId === pendingDraftId &&
      currentConversationId !== pendingDraftId &&
      pendingDestinationRef.current == null
    ) {
      pendingOwnerRef.current = ownerId;
    }
    if (currentDraft && currentDraft.conversationId !== ownerId) {
      const owner = captureComposerDraft(index, currentDraft.conversationId);
      if (owner() && owner.conversationId() === ownerId) {
        if (pendingOwnerRef.current === currentDraft.conversationId) {
          pendingOwnerRef.current = ownerId;
        }
        if (conversationId === currentConversationId) {
          setCurrentDraft((previous) =>
            previous === currentDraft && owner()
              ? { ...previous, conversationId: ownerId }
              : previous,
          );
        }
      }
    }
    if (conversationId === currentConversationId) {
      return;
    }

    const awaitingDestination = pendingDestinationRef.current;
    if (
      currentConversationId === pendingDraftId &&
      awaitingDestination === conversationId &&
      (!isFilesDraftOwnedByThisTab(getFilesDraft(conversationId)) ||
        !mayWriteComposerText(conversationId))
    ) {
      return;
    }

    const startsRun =
      currentConversationId === conversationDraftId && conversationId === pendingDraftId;
    const endsRun =
      currentConversationId === pendingDraftId && conversationId === conversationDraftId;
    /**
     * A send empties the composer before its run starts, so words still in it when a run starts
     * were not sent: a draft written before a rerun, or before a run started elsewhere reached
     * this conversation. They stay in the field, as staged files do. Restoring the pending
     * record over them took them out of it, and the end of the run then cleared the
     * conversation's record, which by then was their only copy.
     */
    const keepsWords = startsRun && (textAreaRef?.current?.value ?? '') !== '';
    if (startsRun) {
      const text = textAreaRef?.current?.value ?? '';
      carriedRef.current.set(conversationDraftId ?? '', { text, left: false });
    } else if (conversationId) {
      carriedRef.current.delete(conversationId);
    }
    const sameComposerPhase =
      currentDraft?.conversationId === (_conversationId ?? Constants.NEW_CONVO) &&
      (keepsWords || (filesRef.current.size > 0 && (startsRun || endsRun)));
    // A rerun changes the storage phase, not the owner of an unrelated live draft.
    if (!sameComposerPhase) {
      setFiles((current) => (current.size === 0 ? current : new Map()));
    }

    /** The key the attachments live under once the pending draft has been moved. A move that
     * storage refuses leaves them behind, and recovery has to read them where they still are. */
    let filesDraftId = conversationId;
    let textDraftId = conversationId;
    let nextConversationId = conversationId;

    try {
      // Check for transition from PENDING_CONVO to a valid conversationId.
      // An ask-answer key is excluded: it is a temporary overlay, not the
      // pending draft's destination. Migrating would delete the very draft
      // the answer-phase swap-back is supposed to restore.
      /** A reload reports no previous key, so the pending draft has to be able to speak for
       * itself: this is only the awaited transition when this tab actually owns a pending record
       * that still holds something. Treating any first mount as the transition put an ordinary
       * conversation on the pending key, which then restored a just-sent attachment back into the
       * composer. */
      const pendingDraftRecord = getFilesDraft(pendingDraftId);
      const pendingDraftHasContent =
        isFilesDraftOwnedByThisTab(pendingDraftRecord) &&
        (pendingDraftRecord.fileIds.length > 0 ||
          Object.keys(pendingDraftRecord.pendingPastes).length > 0 ||
          (getDraft(pendingDraftId) ?? '') !== '');
      const leavesAnswer =
        currentConversationId != null && isAskAnswerDraftId(currentConversationId);
      const fromPending = currentConversationId === pendingDraftId;
      const pendingDestination = pendingDestinationRef.current;
      const pendingOwner = pendingOwnerRef.current ?? currentDraft?.conversationId;
      const sameTemporaryConversation =
        currentDraft?.conversationId === ownerId || pendingOwnerRef.current === ownerId;
      const pendingOwnerMatches =
        pendingOwner === ownerId ||
        (leavesAnswer &&
          currentDraft?.conversationId === ownerId &&
          isNewConversationDraftId(pendingOwner));
      const pendingStorageActive =
        (prevConversationIdRef.current === pendingDraftId ||
          fromPending ||
          (currentConversationId == null && pendingDraftHasContent) ||
          (pendingOwnerMatches && pendingDraftHasContent) ||
          pendingDestination === conversationId) &&
        (pendingDestination == null || pendingDestination === conversationId);
      const returnedToNewChat =
        endsRun &&
        isNewConversationDraftId(conversationId) &&
        (pendingOwner == null || isNewConversationDraftId(pendingOwner));
      if (
        pendingStorageActive &&
        (pendingDestination === conversationId ||
          pendingOwner == null ||
          isNewConversationDraftId(pendingOwner) ||
          isPendingDraftId(pendingOwner) ||
          pendingOwner === ownerId) &&
        conversationId !== pendingDraftId &&
        !isAskAnswerDraftId(conversationId) &&
        (returnedToNewChat ||
          (!isNewConversationDraftId(conversationId) && conversationId.length > 3))
      ) {
        /** The textarea only belongs to the pending draft when leaving `pendingDraftId` directly.
         * When leaving an answer box or returning from another chat, persist that departing draft
         * under its own key and never let its text or files overwrite the migrated message. */
        if (!fromPending && currentConversationId != null && currentConversationId !== '') {
          saveText(currentConversationId);
        }
        /** Two tabs running at once share the default pending key, so the record here may be
         * another tab's: migrating first and checking ownership afterwards moved that tab's text
         * and attachments under this conversation and left it nothing to carry over when its own
         * run finished. This composer's text moves to the conversation only when that key is
         * writable; otherwise the pending key remains the active storage location. */
        /** The destination has to be writable too: another tab viewing this same conversation can
         * own its draft with attachments still on screen, and migrating over it would delete that
         * record and restamp the owner. */
        const pendingOwned = isFilesDraftOwnedByThisTab(getFilesDraft(pendingDraftId));
        const destinationOwned = isFilesDraftOwnedByThisTab(getFilesDraft(conversationId));
        const destinationWritable = destinationOwned && mayWriteComposerText(conversationId);
        if (pendingOwned && !destinationWritable) {
          /** Ours to move but nowhere to move it to. Keep both the draft and the active storage key
           * on the pending id until the destination can be written without clobbering its owner. */
          pendingDestinationRef.current = conversationId;
          filesDraftId = pendingDraftId;
          textDraftId = pendingDraftId;
          nextConversationId = pendingDraftId;
        } else if (pendingOwned) {
          pendingDestinationRef.current = null;
          pendingOwnerRef.current = null;
          /** Move the pending text draft to the new conversationId, with the composer's words when
           * leaving `pendingDraftId` directly. Both describe the same composer and the record is a
           * debounced copy of it, so when they disagree the record is simply older, and restoring
           * it would roll the user's last keystrokes back mid-sentence. An empty composer defers
           * to the record instead: a steer consumes the text and clears the composer
           * programmatically, and run end must not undo that. */
          if (temporary) {
            clearDraft(pendingDraftId);
          } else {
            const liveText = fromPending ? readTextToSave(pendingDraftId) : '';
            migrateTextDraft(pendingDraftId, conversationId, liveText);
          }
          filesDraftId = migrateFilesDraft(pendingDraftId, conversationId);
        } else if (fromPending) {
          const words = readTextToSave(pendingDraftId);
          if (words && !temporary) {
            keepDraft({ id: conversationId, value: words });
          }
          /** Nothing is taken from the record, but this tab's own queued attachments still have
           * to survive the switch. The map is cleared at the top of this effect, so persist them
           * under the destination when it is writable and restore the live map otherwise. */
          const liveFileIds = Array.from(filesRef.current.keys());
          if (liveFileIds.length > 0 && destinationOwned) {
            /** Provenance travels with them, or the restored chips stop being recognised as
             * pastes and lose both editing and New Chat cleanup. It is rebuilt from the session
             * registry rather than the foreign record, which is not ours to read. The unsent
             * paste text cannot come along: this tab was refused the pending key all run, so it
             * was never written anywhere to carry. */
            setFilesDraft(conversationId, {
              fileIds: liveFileIds,
              pendingPastes: {},
              pastedTextIds: liveFileIds.filter((fileId) => isPastedTextFileMarked(fileId)),
            });
          } else if (liveFileIds.length > 0) {
            /** Neither shared key is writable by this tab. The live map is the only copy of these
             * queued attachments, so restore it after the unconditional switch clear rather than
             * dropping it. */
            setFiles(filesRef.current);
          }
        }
      } else if (currentConversationId != null && currentConversationId) {
        saveText(currentConversationId);
      }

      if (preservedTextRef.current?.id !== nextConversationId) {
        preservedTextRef.current = null;
      }
      if (sameComposerPhase) {
        const source = getFilesDraft(currentConversationId!);
        const target = getFilesDraft(filesDraftId);
        if (isFilesDraftOwnedByThisTab(source) && isFilesDraftOwnedByThisTab(target)) {
          const liveIds = Array.from(filesRef.current.keys());
          const pendingPastes = { ...target.pendingPastes };
          for (const id of liveIds) {
            if (source.pendingPastes[id]) pendingPastes[id] = source.pendingPastes[id];
          }
          setFilesDraft(filesDraftId, {
            ...target,
            fileIds: [...new Set([...target.fileIds, ...liveIds])],
            pendingPastes,
          });
        }
        saveText(textDraftId);
      } else if (temporary && endsRun) {
        /** A temporary chat's words are not persisted: keep what was typed during the send when
         * staying on the same conversation, and clear the field when switching to another one. */
        if (!sameTemporaryConversation) {
          if (isFilesDraftOwnedByThisTab(getFilesDraft(filesDraftId))) {
            restoreFiles(filesDraftId);
          }
          setValue('text', '');
        }
      } else if (isFilesDraftOwnedByThisTab(getFilesDraft(filesDraftId))) {
        const pendingPastes = restoreFiles(filesDraftId);
        /**
         * A composer drawn with words already in it (handed to it by whatever drew it) and no
         * record to restore keeps them: an empty record is no draft to put in their place. Only
         * on its first pass, where there is no earlier conversation whose words these could be.
         */
        const startsWithWords =
          currentConversationId == null &&
          pendingPastes.length === 0 &&
          (textAreaRef?.current?.value ?? '') !== '' &&
          (getDraft(textDraftId) ?? '') === '';
        if (startsWithWords) {
          saveText(textDraftId);
        } else {
          restoreText(textDraftId, pendingPastes);
        }
      } else if (leavesAnswer) {
        /** Another tab owns the destination draft so we cannot restore it, but the departing
         * answer must still leave the composer so it cannot be sent as a normal message. */
        setValue('text', '');
      }
    } catch (e) {
      console.error(e);
    }

    prevConversationIdRef.current = nextConversationId;
    const owner = _conversationId ?? Constants.NEW_CONVO;
    setCurrentDraft((previous) =>
      previous?.id === nextConversationId && previous.conversationId === owner
        ? previous
        : { id: nextConversationId, conversationId: owner },
    );
  }, [
    index,
    ownershipVersion,
    currentDraft,
    currentConversationId,
    conversationDraftId,
    conversationId,
    _conversationId,
    pendingDraftId,
    restoreFiles,
    textAreaRef,
    restoreText,
    saveDrafts,
    saveText,
    temporary,
    setFiles,
    setValue,
    readTextToSave,
  ]);

  useEffect(() => {
    const destination = pendingDestinationRef.current;
    if (!saveDrafts || !destination || destination !== conversationId) {
      return;
    }
    const retry = () => {
      if (
        pendingDestinationRef.current === destination &&
        isFilesDraftOwnedByThisTab(getFilesDraft(destination)) &&
        mayWriteComposerText(destination)
      ) {
        setOwnershipVersion((version) => version + 1);
      }
    };
    return subscribeDraftOwnership(destination, retry);
  }, [conversationId, currentDraft, saveDrafts]);

  useEffect(() => {
    const draftStorageId = activeStorageId;
    if (!saveDrafts || draftStorageId == null || draftStorageId === '' || fileList == null) {
      return;
    }

    const pendingPastes = restoreFiles(draftStorageId);
    if (pendingPastes.length > 0) {
      restoreText(draftStorageId, pendingPastes);
    }
  }, [activeStorageId, fileList, restoreFiles, restoreText, saveDrafts]);

  useEffect(() => {
    // This useEffect is responsible for saving or removing the current conversation's file drafts
    // in localStorage whenever the file attachments change.
    // It ensures that the file drafts are kept up-to-date and can be restored
    // when the conversation is revisited.
    const draftStorageId = currentConversationId ?? conversationId;
    if (currentDraft && currentDraft.conversationId !== (_conversationId ?? Constants.NEW_CONVO)) {
      return;
    }

    if (!saveDrafts || draftStorageId == null || draftStorageId === '' || fileList == null) {
      return;
    }
    const restoring = restoringFileIds.current;
    if (restoring?.id === draftStorageId) {
      if (Array.from(restoring.ids).some((id) => !files.has(id))) return;
      restoringFileIds.current = null;
    }

    const existingDraft = getFilesDraft(draftStorageId);
    if (!isFilesDraftOwnedByThisTab(existingDraft)) {
      return;
    }
    const pendingFileIds = Object.keys(existingDraft.pendingPastes);
    const draftFileIds = [
      ...fileIds,
      ...pendingFileIds.filter((fileId) => !fileIds.includes(fileId)),
      ...existingDraft.fileIds.filter(
        (fileId) =>
          !fileIds.includes(fileId) &&
          !pendingFileIds.includes(fileId) &&
          (hasPendingFileSearchUpload(
            fileId,
            currentDraft?.conversationId ?? _conversationId ?? Constants.NEW_CONVO,
          ) ||
            hasInFlightUpload(
              fileId,
              currentDraft?.conversationId ?? _conversationId ?? Constants.NEW_CONVO,
            )),
      ),
    ];
    const liveIds = new Set(draftFileIds);
    files.forEach((file, key) => {
      liveIds.add(key);
      if (file.file_id != null) {
        liveIds.add(file.file_id);
      }
      if (file.temp_file_id != null && file.temp_file_id !== '') {
        liveIds.add(file.temp_file_id);
      }
    });
    /** Provenance is rebuilt, not just filtered. A paste queued during a run has its pending
     * draft taken by `takeComposerDraft`, so choosing Edit message later restores the upload into
     * an otherwise empty composer with nothing recording that it was ever a generated paste.
     * Filtering alone left it unmarked, and an unmarked restored chip is treated as a shared
     * attachment: removing it would not delete it and New Chat would skip it, so the unsent upload
     * was orphaned. The session registry still knows, so it is asked. */
    const pastedTextIds = (existingDraft.pastedTextIds ?? []).filter((id) => liveIds.has(id));
    const claimed = new Set(pastedTextIds);
    for (const id of liveIds) {
      if (!claimed.has(id) && isPastedTextFileMarked(id)) {
        pastedTextIds.push(id);
        claimed.add(id);
      }
    }
    const textPreviews = { ...existingDraft.textPreviews };
    for (const [id, file] of files) {
      if (!claimed.has(id) && !claimed.has(file.file_id)) continue;
      const text = file.pastedText ?? file.textPreview ?? file.text;
      if (text != null) textPreviews[id] = text;
    }
    setFilesDraft(draftStorageId, {
      textPreviews,
      fileIds: draftFileIds,
      pastedTextIds,
      pendingPastes: existingDraft.pendingPastes,
    });
  }, [
    conversationId,
    saveDrafts,
    currentDraft,
    currentConversationId,
    fileIds,
    files,
    fileList,
    _conversationId,
  ]);

  return { consumeDraft, preserveText, settleText, isStored };
};
