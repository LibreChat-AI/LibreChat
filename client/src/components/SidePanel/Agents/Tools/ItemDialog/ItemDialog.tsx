import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { OGDialog, OGDialogContent } from '@librechat/client';
import type { AgentItem } from '../items/types';
import { AgentPickerPortalContext } from '../../Advanced/AgentList';
import { useWorkspace } from '~/components/Workspace/presentation';
import { HEADING_ID } from '~/components/Secrets/shown';
import ItemDialogHeader from './ItemDialogHeader';
import ItemDialogBody from './ItemDialogBody';
import { cn } from '~/utils';

interface Props {
  item: AgentItem | null;
  triggerRef?: React.RefObject<HTMLButtonElement>;
  agentId: string;
  onClose: () => void;
}

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** The focused element and everything holding it, nearest first. */
const focusPath = (): HTMLElement[] => {
  const path: HTMLElement[] = [];
  let node = document.activeElement;
  while (node instanceof HTMLElement && node !== document.body) {
    path.push(node);
    node = node.parentElement;
  }
  return path;
};

/** The opener, or what is left nearest to where it was: removing a tool takes its row with it. */
const returnTarget = ([opener, ...holders]: HTMLElement[]): HTMLElement | null => {
  if (opener?.isConnected) {
    return opener;
  }
  for (const holder of holders) {
    if (!holder.isConnected) {
      continue;
    }
    const target =
      holder.querySelector<HTMLElement>('[data-return-focus]:not([disabled])') ??
      holder.querySelector<HTMLElement>(FOCUSABLE);
    if (target != null) {
      return target;
    }
  }
  return null;
};

export default function ItemDialog({ item: selected, agentId, onClose, triggerRef }: Props) {
  const workspace = useWorkspace();
  // Radix owns the exit animation. Keep the last body and its width until it unmounts.
  const previous = useRef(selected);
  useLayoutEffect(() => {
    if (selected) previous.current = selected;
  }, [selected]);
  const item = selected ?? previous.current;
  const [portalElement, setPortalElement] = useState<HTMLDivElement | null>(null);
  const isOrchestration =
    item?.kind === 'builtin' &&
    (item.id === 'subagents' || item.id === 'subagent_graphs' || item.id === 'handoffs');
  const isServer = item?.kind === 'mcp';
  const isAction = item?.kind === 'action';
  const contentRef = useRef<HTMLDivElement | null>(null);
  const openedFrom = useRef<HTMLElement[]>([]);
  const setContent = useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node;
    setPortalElement(node);
  }, []);

  /** Without this, Radix focuses the first focusable element, which for orchestration items is
   *  the info hover card trigger, so the card opens on focus as soon as the dialog does. A body
   *  that opens to be filled in marks the field to start from: its own `autoFocus` runs while the
   *  dialog underneath still holds focus, and is undone. */
  const handleOpenAutoFocus = (event: Event) => {
    event.preventDefault();
    openedFrom.current = triggerRef?.current ? [triggerRef.current] : focusPath();
    const content = contentRef.current;
    (content?.querySelector<HTMLElement>('[data-autofocus]') ?? content)?.focus();
  };

  /** Radix returns focus to a `DialogTrigger`, and this dialog has none: rows, cards and menus
   *  open it, so without this a close leaves the focus on the page body. The page of the secrets
   *  opens from here in place of the opener. */
  const handleCloseAutoFocus = (event: Event) => {
    previous.current = null;
    const target = document.getElementById(HEADING_ID) ?? returnTarget(openedFrom.current);
    if (target == null) {
      return;
    }
    event.preventDefault();
    target.focus();
  };

  return (
    <OGDialog
      triggerRef={triggerRef}
      open={selected !== null}
      onOpenChange={(next) => !next && onClose()}
    >
      <OGDialogContent
        ref={setContent}
        showCloseButton={!workspace || !isServer}
        tabIndex={-1}
        focusOutline="hidden"
        onOpenAutoFocus={handleOpenAutoFocus}
        onEscapeKeyDown={(event) => {
          // The dialog receives Escape in capture before the help card can dismiss itself.
          if (
            isServer &&
            contentRef.current?.querySelector(
              '[data-options] button[data-state="open"], [data-options] input:focus:not(:placeholder-shown)',
            )
          ) {
            event.preventDefault();
          }
        }}
        onCloseAutoFocus={handleCloseAutoFocus}
        className={cn(
          'w-11/12 gap-0 md:max-h-[85dvh]',
          isOrchestration ? 'overflow-visible' : 'overflow-hidden',
          isAction && 'max-w-5xl',
          isServer && 'max-w-[52rem]',
          !isAction &&
            !isServer &&
            (item?.id === 'subagent_graphs' ? 'max-w-3xl' : 'max-w-[35rem]'),
        )}
        data-testid="item-dialog"
      >
        {item && (
          <div className="flex max-h-[calc(85dvh-3rem)] min-w-0 flex-col">
            {!isServer && <ItemDialogHeader item={item} />}
            <div
              className={cn(
                !isServer && 'pt-2',
                isAction && 'overflow-hidden',
                isAction || isServer
                  ? 'flex min-h-0 flex-1 flex-col'
                  : '-mx-theme-dialog-x px-theme-dialog-x flex-1 overflow-y-auto',
              )}
            >
              <AgentPickerPortalContext.Provider value={portalElement}>
                <ItemDialogBody item={item} agentId={agentId} onClose={onClose} />
              </AgentPickerPortalContext.Provider>
            </div>
          </div>
        )}
      </OGDialogContent>
    </OGDialog>
  );
}
