import { useRef, useMemo, useState, useLayoutEffect } from 'react';
import { v4 as uuid } from 'uuid';
import { Plus } from 'lucide-react';
import { readPluginRefusalError } from '@librechat/chat';
import { atom, useAtomValue, useSetAtom, useStore } from 'jotai';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button, TooltipAnchor, useToastContext } from '@librechat/client';
import { dataService, QueryKeys, MutationKeys } from 'librechat-data-provider';
import type { TMessage, PlaygroundChange, PlaygroundState } from 'librechat-data-provider';
import type { PluginRefusal } from '@librechat/chat';
import { siblingIdxFamily } from '~/components/Chat/Messages/Thread/state';
import { playgroundSession, playgroundEditing } from './state';
import { getResponseErrorCode } from '~/utils/errors';
import { playgroundReason } from './usePlayground';
import { useLocalize } from '~/hooks';
import Reveal from './Reveal';
import Editor from './Editor';
import { cn } from '~/utils';

type Insert = Extract<PlaygroundChange, { action: 'insert' }>;

export default function Gap({
  message,
  conversationId,
  state,
  selection,
}: {
  message: TMessage;
  conversationId: string;
  state: PlaygroundState;
  selection?: Insert['selection'];
}) {
  const setSession = useSetAtom(playgroundSession);
  /** Keyboard focus reveals the control; a `:has()` variant here compiles to an unbounded rule. */
  const [keyboard, setKeyboard] = useState(false);
  /** Why a plugin did not let the last try in. */
  const [held, setHeld] = useState<PluginRefusal | null>(null);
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
  const editing = useAtomValue(playgroundEditing);
  const localize = useLocalize();
  const client = useQueryClient();
  const { showToast } = useToastContext();
  const trigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (session?.focusId !== message.messageId || !trigger.current) return;
    trigger.current.focus({ preventScroll: true });
    setSession((current) =>
      current?.focusId === message.messageId ? { ...current, focusId: undefined } : current,
    );
  }, [message.messageId, session?.focusId, setSession]);
  const key = [QueryKeys.playground, conversationId];
  const editor = session?.editor?.id === message.messageId ? session.editor : undefined;
  const covered = state?.covered.includes(message.messageId);
  const reason = state?.reason;
  const refusalCode = reason ?? (covered ? 'compaction_history_locked' : undefined);
  const refusal = refusalCode && localize(playgroundReason(refusalCode));
  const { mutate } = useMutation<{ messageId: string }, unknown, Insert>({
    mutationKey: [MutationKeys.changePlayground, conversationId],
    mutationFn: (change) => dataService.changePlayground(conversationId, change),
    onSuccess: async ({ messageId }, change) => {
      store.set(siblingIdxFamily(messageId), store.get(siblingIdxFamily(change.parentMessageId)));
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
      const kept = readPluginRefusalError(error);
      setHeld(kept);
      if (kept == null && store.get(playgroundSession)?.editor?.requestId === change.requestId) {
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
  const start = () => {
    if (editing) return;
    setHeld(null);
    const draft = {
      role: message.isCreatedByUser ? ('assistant' as const) : ('user' as const),
      text: '',
    };
    setSession({
      conversationId,
      editor: {
        id: message.messageId,
        original: draft,
        draft,
        revision: state.revision,
        requestId: uuid(),
        parent: message.parentMessageId,
      },
    });
  };
  const save = (sendUnchecked?: boolean) => {
    if (!session || !editor || session.saving || refusal) return;
    setHeld(null);
    setSession({ ...session, saving: true });
    mutate({
      ...editor.draft,
      revision: editor.revision,
      requestId: editor.requestId,
      action: 'insert',
      parentMessageId: message.messageId,
      ...(sendUnchecked === true && { sendUnchecked }),
      ...(editor.draft.role === 'assistant' && selection && { selection }),
    });
  };
  const shown = 'opacity-100';
  return (
    <div
      className="group/gap w-full"
      onFocusCapture={(event) => setKeyboard(event.target.matches(':focus-visible'))}
      onBlurCapture={() => setKeyboard(false)}
    >
      <div className="relative flex h-7 items-center justify-center">
        <div
          aria-hidden="true"
          className={cn(
            'bg-border-light absolute inset-x-0 top-1/2 h-px opacity-0',
            'transition-opacity duration-150 motion-reduce:transition-none',
            'group-hover/gap:opacity-100',
            keyboard && shown,
            !keyboard && '[@media(hover:none)]:opacity-0',
          )}
        />
        <div
          className={cn(
            'relative opacity-0 transition-opacity duration-150 motion-reduce:transition-none',
            'group-hover/gap:opacity-100',
            !keyboard && '[@media(hover:none)]:opacity-70',
            (editor || keyboard) && shown,
          )}
        >
          <TooltipAnchor
            description={localize('com_ui_playground_add')}
            render={
              <Button
                id={`playground-add-${message.messageId}`}
                ref={trigger}
                type="button"
                size="icon-sm"
                shape="round"
                variant="secondary"
                disabled={editing}
                aria-label={localize('com_ui_playground_add')}
                aria-describedby={message.messageId}
                onClick={start}
              >
                <Plus className="size-4" aria-hidden="true" />
              </Button>
            }
          />
        </div>
      </div>
      <Reveal>
        {session && editor ? (
          <Editor
            draft={editor.draft}
            saving={!!session.saving}
            reason={refusal}
            notice={editor.detached ? localize('com_ui_playground_anchor_removed') : undefined}
            onCancel={() => {
              setSession({ conversationId });
              requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
            }}
            onChange={(draft) => setSession({ ...session, editor: { ...editor, draft } })}
            held={held}
            onSave={() => save()}
            onSkip={() => save(true)}
          />
        ) : null}
      </Reveal>
    </div>
  );
}
