import type { ReactNode } from 'react';
import { useWorkspace } from '~/components/Workspace/presentation';
import { PanelFooter } from '~/components/ui';

/** The agent card already surrounds the actions. Only the sidebar has a separate bar. */
export default function EditorFooter({ children }: { children: ReactNode }) {
  const page = useWorkspace();
  return page ? (
    <footer className="flex shrink-0 items-center justify-end px-3 py-2">{children}</footer>
  ) : (
    <PanelFooter>{children}</PanelFooter>
  );
}
