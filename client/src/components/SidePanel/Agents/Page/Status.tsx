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
  // Reserve the longer label so the first edit cannot move the toolbar to a second line.
  return (
    <span className="inline-grid justify-items-center">
      <span className="col-start-1 row-start-1">
        {localize(unsaved ? 'com_agents_editor_save_and_chat' : 'com_agents_start_chat')}
      </span>
      <span aria-hidden="true" className="invisible col-start-1 row-start-1">
        {localize(unsaved ? 'com_agents_start_chat' : 'com_agents_editor_save_and_chat')}
      </span>
    </span>
  );
}
