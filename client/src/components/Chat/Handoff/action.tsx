import { useRef, useState } from 'react';
import { GitFork } from 'lucide-react';
import { useLocalize } from '@librechat/client';
import type { TMessage } from 'librechat-data-provider';
import type { MenuItemProps } from '~/common';
import { selectLineage } from './selection';
import HandoffDialog from './Dialog';

export type HandoffAction = { item: MenuItemProps; dialog: React.ReactNode };

export function useHandoffAction(source?: {
  user: string;
  conversation: string;
  anchor?: string;
  getMessages: () => TMessage[] | undefined;
}): HandoffAction | undefined {
  const localize = useLocalize();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [selection, setSelection] = useState<{
    user: string;
    conversation: string;
    anchor?: string;
    lineage: string[] | null;
  }>();
  if (!source) return;
  const select = () => {
    const { user, conversation, anchor, getMessages } = source;
    setSelection({
      user,
      conversation,
      anchor,
      lineage: anchor ? selectLineage(getMessages(), conversation, anchor) : null,
    });
  };
  return {
    item: {
      id: 'session-handoff',
      label: localize('com_ui_handoff'),
      icon: <GitFork className="text-text-secondary size-4" aria-hidden="true" />,
      hideOnClick: false,
      ref: triggerRef,
      render: (props) => <button {...props} />,
      onClick: select,
    },
    dialog:
      selection?.conversation === source.conversation && selection.user === source.user ? (
        <HandoffDialog
          {...selection}
          onStartFresh={select}
          triggerRef={triggerRef}
          onClose={() => setSelection(undefined)}
        />
      ) : null,
  };
}
