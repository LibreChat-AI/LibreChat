import { MessageSquarePlus } from 'lucide-react';
import type { SaveState } from '~/components/Workspace/Page/Status';
import Status from '~/components/Workspace/Page/Status';
import { useUnsaved } from './unsaved';
import { useLocalize } from '~/hooks';

export type { SaveState };
export default Status;

/** The status of the form it sits in: a saved agent reads as unsaved once it is edited. */
export function FormStatus({
  state,
  ...rest
}: {
  state: SaveState;
  version?: number;
  className?: string;
}) {
  const unsaved = useUnsaved();
  return <Status state={state === 'saved' && unsaved ? 'unsaved' : state} {...rest} />;
}

/** The bar's own way into a chat, which says so when it will save first. */
export function StartLabel() {
  const localize = useLocalize();
  const unsaved = useUnsaved();
  return (
    <>
      <MessageSquarePlus className="size-theme-icon" aria-hidden="true" />
      {localize(unsaved ? 'com_agents_editor_save_and_chat' : 'com_agents_start_chat')}
    </>
  );
}
