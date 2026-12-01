import { useRef, useMemo, useLayoutEffect } from 'react';
import { v4 as uuid } from 'uuid';
import { atom, useAtomValue, useSetAtom, useStore } from 'jotai';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button, useLocalize, useToastContext } from '@librechat/client';
import { dataService, QueryKeys, MutationKeys } from 'librechat-data-provider';
import type { PlaygroundChange, PlaygroundState, TMessage } from 'librechat-data-provider';
import { siblingIdxFamily } from '~/components/Chat/Messages/Thread/state';
import { getResponseErrorCode } from '~/utils/errors';
import { playgroundReason } from './usePlayground';
import { playgroundSession } from './state';
import Reveal from './Reveal';
import Editor from './Editor';

const editorOpen = atom((get) => !!get(playgroundSession)?.editor);

export default function Gap({
  message,
  conversationId,
  state,
}: {
  message: TMessage;
  conversationId: string;
  state: PlaygroundState;
}) {
  const setSession = useSetAtom(playgroundSession);
  const store = useStore();
  const ownSession = useMemo(
    () =>
      atom((get) => {
        const current = get(playgroundSession);
        return current?.editor?.id === message.messageId || current?.focusId === message.messageId
          ? current
          : null;
      }),
    [message.messageId],
  );
  const session = useAtomValue(ownSession);
  const editing = useAtomValue(editorOpen);
  const localize = useLocalize();
  const client = useQueryClient();
  const { showToast } = useToastContext();
  const trigger = useRef<HTMLButtonElement>(null);
  const correct = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (session?.focusId !== message.messageId || !trigger.current) return;
    const target = session.focusEdit ? correct.current : trigger.current;
    target?.focus({ preventScroll: true });
    setSession((current) =>
      current?.focusId === message.messageId ? { ...current, focusId: undefined } : current,
    );
  }, [message.messageId, session?.focusId, session?.focusEdit, setSession]);
  const key = [QueryKeys.playground, conversationId];
  const editor = session?.editor?.id === message.messageId ? session.editor : undefined;
  const manual = message.playgroundOrigin === true;
  const covered = state?.covered.includes(message.messageId);
  const reason = state?.reason;
  const refusalCode = reason ?? (covered ? 'compaction_history_locked' : undefined);
  const refusal = refusalCode && localize(playgroundReason(refusalCode));
  const correctionLocked =
    editor?.action === 'correct' && state?.shared.includes(message.messageId);
  const { mutate } = useMutation<{ messageId: string }, unknown, PlaygroundChange>({
    mutationKey: [MutationKeys.changePlayground, conversationId],
    mutationFn: (change) => dataService.changePlayground(conversationId, change),
    onSuccess: async ({ messageId }, change) => {
      if (change.action === 'insert') {
        store.set(siblingIdxFamily(messageId), store.get(siblingIdxFamily(change.parentMessageId)));
      }
      await Promise.all([
        client.invalidateQueries([QueryKeys.messages, conversationId]),
        client.invalidateQueries(key),
        client.invalidateQueries([QueryKeys.searchResults]),
      ]);
      if (store.get(playgroundSession)?.editor?.requestId !== change.requestId) return;
      const refreshed =
        client.getQueryState([QueryKeys.messages, conversationId])?.status === 'success';
      if (!refreshed) {
        showToast({ message: localize('com_ui_playground_refresh'), status: 'warning' });
      }
      setSession((current) =>
        current?.conversationId === conversationId && current.editor?.requestId === change.requestId
          ? {
              conversationId,
              focusId: refreshed ? messageId : undefined,
              focusEdit: change.action === 'correct',
            }
          : current,
      );
      // Release a target that never mounted before the next paint.
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          setSession((current) =>
            current?.conversationId === conversationId && current.focusId === messageId
              ? { ...current, focusId: undefined }
              : current,
          );
        }),
      );
    },
    onError: async (error, change) => {
      const code = getResponseErrorCode(error);
      if (store.get(playgroundSession)?.editor?.requestId === change.requestId) {
        showToast({ message: localize(playgroundReason(code)), status: 'error' });
      }
      await Promise.all([
        client.invalidateQueries(key),
        client.invalidateQueries([QueryKeys.messages, conversationId]),
      ]);
      const refreshed = client.getQueryState<PlaygroundState>(key);
      setSession((current) => {
        if (
          current?.conversationId !== conversationId ||
          current.editor?.requestId !== change.requestId
        )
          return current;
        if (code === 'playground_stale' && refreshed?.status === 'success' && refreshed.data) {
          return {
            ...current,
            saving: false,
            editor: {
              ...current.editor,
              revision: refreshed.data.revision,
              requestId: uuid(),
            },
          };
        }
        return { ...current, saving: false };
      });
    },
  });
  if (!editor && (covered || reason)) return null;
  const start = (action: 'insert' | 'correct') => {
    if (editing) return;
    const draft =
      action === 'correct'
        ? {
            role: message.isCreatedByUser ? ('user' as const) : ('assistant' as const),
            text: message.text ?? '',
          }
        : { role: 'user' as const, text: '' };
    setSession({
      conversationId,
      editor: {
        id: message.messageId,
        action,
        original: draft,
        draft,
        revision: state.revision,
        requestId: uuid(),
      },
    });
  };
  const rows = editor
    ? client.getQueryData<TMessage[]>([QueryKeys.messages, conversationId])
    : undefined;
  return (
    <div className="w-full">
      <div className="flex justify-center">
        <div className="motion-safe:animate-in motion-safe:fade-in flex items-center gap-1">
          <Button
            id={`playground-insert-${message.messageId}`}
            ref={trigger}
            type="button"
            size="sm"
            variant="ghost"
            disabled={editing}
            onClick={() => start('insert')}
          >
            {localize('com_ui_playground_insert')}
          </Button>
          {manual && (
            <Button
              ref={correct}
              type="button"
              size="sm"
              variant="ghost"
              disabled={editing}
              onClick={() => start('correct')}
            >
              {localize('com_ui_edit')}
            </Button>
          )}
        </div>
      </div>
      <Reveal>
        {session && editor ? (
          <Editor
            draft={editor.draft}
            replies={rows?.filter((row) => row.parentMessageId === message.messageId).length ?? 0}
            correcting={editor.action === 'correct'}
            saving={!!session.saving}
            reason={correctionLocked ? localize('com_ui_playground_shared') : refusal}
            onCancel={() => {
              setSession({ conversationId });
              const button = editor.action === 'correct' ? correct : trigger;
              requestAnimationFrame(() => button.current?.focus({ preventScroll: true }));
            }}
            onChange={(draft) => setSession({ ...session, editor: { ...editor, draft } })}
            onSave={() => {
              if (session.saving || correctionLocked || refusal) return;
              setSession({ ...session, saving: true });
              const fields = {
                ...editor.draft,
                revision: editor.revision,
                requestId: editor.requestId,
              };
              mutate(
                editor.action === 'insert'
                  ? { ...fields, action: 'insert', parentMessageId: message.messageId }
                  : { ...fields, action: 'correct', messageId: message.messageId },
              );
            }}
          />
        ) : null}
      </Reveal>
    </div>
  );
}
