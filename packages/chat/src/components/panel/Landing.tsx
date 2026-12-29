import type { ReactElement, ReactNode } from 'react';
import { useThread } from './context';

/** The host's own content for a new chat, such as a greeting or suggestions, in the place LibreChat's
 *  welcome screen takes. Gone once the first message is sent. It scrolls when the panel is too short for
 *  it, so the composer below stays in view. */
export function ChatPanelLanding({ children }: { children: ReactNode }): ReactElement | null {
  const { landing } = useThread('ChatPanelLanding');
  return landing ? <div className="min-h-0 w-full overflow-y-auto">{children}</div> : null;
}
