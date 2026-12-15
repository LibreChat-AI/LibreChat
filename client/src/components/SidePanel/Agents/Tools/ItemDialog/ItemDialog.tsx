import { useCallback, useRef, useState } from 'react';
import { Button, OGDialog, OGDialogContent } from '@librechat/client';
import type { AgentItem } from '../items/types';
import { AgentPickerPortalContext } from '../../Advanced/AgentList';
import ItemDialogHeader from './ItemDialogHeader';
import ItemDialogBody from './ItemDialogBody';
import { FooterSlotContext } from './slot';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

interface Props {
  item: AgentItem | null;
  agentId: string;
  onClose: () => void;
  /** Takes the item off the agent. Given only where the dialog is the one place to do so. */
  onRemove?: () => void;
  /** Opened from inside another dialog (the skills picker), which owns the agent's settings. */
  nested?: boolean;
}

export default function ItemDialog({ item, agentId, onClose, onRemove, nested = false }: Props) {
  const localize = useLocalize();
  const [portalElement, setPortalElement] = useState<HTMLDivElement | null>(null);
  const [footerSlot, setFooterSlot] = useState<HTMLDivElement | null>(null);
  const isOrchestration =
    item?.kind === 'builtin' &&
    (item.id === 'subagents' || item.id === 'subagent_graphs' || item.id === 'handoffs');
  const isAction = item?.kind === 'action';
  /** Actions and web search end in their own Save, so they bring their own footer. */
  const ownFooter = isAction || item?.id === 'web_search';
  const contentRef = useRef<HTMLDivElement | null>(null);
  const setContent = useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node;
    setPortalElement(node);
  }, []);

  /** Without this, Radix focuses the first focusable element, which for orchestration items is
   *  the info hover card trigger, so the card opens on focus as soon as the dialog does. */
  const handleOpenAutoFocus = (event: Event) => {
    event.preventDefault();
    contentRef.current?.focus();
  };
  return (
    <OGDialog open={item !== null} onOpenChange={(next) => !next && onClose()}>
      <OGDialogContent
        ref={setContent}
        tabIndex={-1}
        focusOutline="hidden"
        onOpenAutoFocus={handleOpenAutoFocus}
        className={cn(
          'w-11/12 gap-0 p-0 md:max-h-[85dvh]',
          isOrchestration ? 'overflow-visible' : 'overflow-hidden',
          isAction && 'max-w-5xl',
          !isAction && (item?.id === 'subagent_graphs' ? 'max-w-3xl' : 'max-w-[35rem]'),
        )}
        data-testid="item-dialog"
      >
        {item && (
          <div className="flex max-h-[85dvh] min-w-0 flex-col">
            <ItemDialogHeader item={item} />
            <div
              className={cn(
                '@container px-6 pt-1 pb-6',
                isAction
                  ? 'flex min-h-0 flex-1 flex-col overflow-hidden'
                  : 'flex-1 overflow-y-auto',
              )}
            >
              <AgentPickerPortalContext.Provider value={portalElement}>
                <FooterSlotContext.Provider value={footerSlot}>
                  <ItemDialogBody item={item} agentId={agentId} onClose={onClose} nested={nested} />
                </FooterSlotContext.Provider>
              </AgentPickerPortalContext.Provider>
            </div>
            {(!ownFooter || onRemove != null) && (
              <div className="flex items-center gap-2 px-6 pb-6">
                <div ref={setFooterSlot} className="contents" />
                {onRemove != null && (
                  <Button type="button" variant="outline" onClick={onRemove}>
                    {localize('com_ui_tools_remove')}
                  </Button>
                )}
                {/* Actions and web search save from their own form, so they end there instead of in Done. */}
                {!ownFooter && (
                  <Button type="button" className="ms-auto" onClick={onClose}>
                    {localize('com_ui_done')}
                  </Button>
                )}
              </div>
            )}
          </div>
        )}
      </OGDialogContent>
    </OGDialog>
  );
}
