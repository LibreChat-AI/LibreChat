import { useLayoutEffect } from 'react';
import { atom, useStore } from 'jotai';
import { useToastContext } from '@librechat/client';
import { stagePassage } from '@librechat/chat/react';
import { diffPreviewText } from '@librechat/chat/components';
import { MAX_QUOTE_COUNT, composerTextareaId } from '@librechat/chat';
import type { UseFormSetValue } from 'react-hook-form';
import type { ChatFormValues } from '~/common';
import type { Change, Command } from './work';
import { useLocalize } from '~/hooks';

type Writer = {
  id: string;
  add: (text: string, fix: boolean, focusField?: boolean) => boolean;
};
export const writerAtom = atom<Writer | null>(null);

const limit = 1500;

/** Stay within the passage limit even for a long command or path, without splitting a pair. */
function clip(text: string, room: number): string {
  const end = text.charCodeAt(room - 1);
  return text.slice(0, end >= 0xd800 && end <= 0xdbff ? room - 1 : room);
}

export function passage(item: Command | Change, selection = ''): string {
  if ('path' in item)
    return clip(`${item.path}\n${selection || diffPreviewText(item.parsed)}`, limit);
  if (selection) return clip(selection, limit);
  const prefix = item.command ? `$ ${clip(item.command, limit / 2)}\n` : '';
  const result = (item.call.output ?? '').replace(/^\[starting directory[^\n]*\n/, '');
  const errors = item.failed ? result.indexOf('stderr:\n') : -1;
  const output = errors < 0 ? result : result.slice(errors + 'stderr:\n'.length);
  const room = limit - prefix.length;
  if (output.length <= room) return prefix + output;
  const tail = output.slice(1 - room);
  return prefix + '…' + tail.replace(/^[\udc00-\udfff]/, '');
}

/** The actual field grants the capability. A read-only screen never mounts one. */
export function useWorkWriter(id: string | null, setValue: UseFormSetValue<ChatFormValues>) {
  const store = useStore();
  const localize = useLocalize();
  const { showToast } = useToastContext();
  useLayoutEffect(() => {
    if (!id) return;
    const writer: Writer = {
      id,
      add(text, fix, focusField = true) {
        const field = document.getElementById(composerTextareaId(0));
        if (
          store.get(writerAtom) !== writer ||
          !(field instanceof HTMLTextAreaElement) ||
          field.disabled ||
          field.readOnly ||
          !text.trim()
        )
          return false;
        if (stagePassage(store, id, text) === 'limit') {
          showToast({
            message: localize('com_ui_quote_limit', { 0: MAX_QUOTE_COUNT }),
            status: 'warning',
          });
          return false;
        }
        // Inserting at the cursor would replace the user's selection.
        const request = localize('com_ui_work_fix_text');
        const draft = field.value;
        if (fix && !draft.includes(request)) {
          setValue('text', draft ? `${draft}\n${request}` : request, {
            shouldDirty: true,
            shouldValidate: true,
          });
        }
        if (focusField) {
          requestAnimationFrame(() => {
            if (field.isConnected && store.get(writerAtom)?.id === id) field.focus();
          });
        }
        return true;
      },
    };
    store.set(writerAtom, writer);
    return () => {
      if (store.get(writerAtom) === writer) store.set(writerAtom, null);
    };
  }, [store, id, localize, setValue, showToast]);
}
