import type { ReactElement, ReactNode } from 'react';
import type { ChatTargetOption } from '../pane/Agents';
import { PlaceContext, usePanel } from './context';
import { AgentPicker } from '../pane/Agents';

export type ChatPanelPickerProps = {
  /** The host's own choices, such as a model spec, listed above the reader's agents. */
  options?: readonly ChatTargetOption[];
  /** Rows at the end of the menu, such as a `ChatPanelLink`. */
  children?: ReactNode;
};

/** Chooses what the next turn runs against: one of the host's options, or an agent of the reader's. */
export function ChatPanelPicker({ options, children }: ChatPanelPickerProps): ReactElement {
  const { backend, sessionKey, link, view } = usePanel('ChatPanelPicker');
  const { target, targetStatus } = view.snapshot;
  return (
    <AgentPicker
      backend={backend}
      sessionKey={sessionKey}
      value={targetStatus === 'unavailable' ? null : target}
      options={options}
      onChange={link.select}
    >
      {children != null && <PlaceContext.Provider value="menu">{children}</PlaceContext.Provider>}
    </AgentPicker>
  );
}
