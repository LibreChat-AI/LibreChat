import type { TMessage } from 'librechat-data-provider';
import type { ReactElement, ReactNode } from 'react';
import { HoverButton } from '../messages/HoverButtons';
import { SpotContext, useWithin } from './context';

export type ChatPanelActionProps = {
  /** Names the button, in its tooltip and to a screen reader. */
  label: string;
  icon: ReactNode;
  /** Which messages offer it. Absent, every reply that did not fail. A reply still being written
   *  never does. */
  when?: (message: TMessage) => boolean;
  onSelect: (selected: { message: TMessage; conversationId: string }) => void;
};

/** A button of the host's own in each message's toolbar, after LibreChat's own actions. */
export function ChatPanelAction({
  label,
  icon,
  when,
  onSelect,
}: ChatPanelActionProps): ReactElement | null {
  const spot = useWithin(SpotContext, 'ChatPanelAction', 'ChatPanelMessages');
  if (spot.live) {
    return null;
  }
  const { message, conversationId, isLast } = spot;
  const offered = when ? when(message) : !message.isCreatedByUser && message.error !== true;
  if (!offered) {
    return null;
  }
  return (
    <HoverButton
      title={label}
      icon={
        <span className="block size-[1.1875rem] [&>svg]:size-full" aria-hidden="true">
          {icon}
        </span>
      }
      isLast={isLast}
      onClick={() => onSelect({ message, conversationId })}
    />
  );
}
