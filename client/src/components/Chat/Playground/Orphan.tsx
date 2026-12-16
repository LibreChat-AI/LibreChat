import { useAtom } from 'jotai';
import { useLocalize } from '@librechat/client';
import { playgroundSession } from './state';
import Editor from './Editor';

/** A draft whose conversation lost every message keeps its text, with nowhere to insert it. */
export default function Orphan({ conversationId }: { conversationId: string }) {
  const [session, setSession] = useAtom(playgroundSession);
  const localize = useLocalize();
  const editor = session?.conversationId === conversationId ? session.editor : undefined;
  if (!session || !editor) {
    return null;
  }
  return (
    <Editor
      draft={editor.draft}
      saving={false}
      reason={localize('com_ui_playground_no_messages')}
      notice={localize('com_ui_playground_anchor_removed')}
      onChange={(draft) => setSession({ ...session, editor: { ...editor, draft } })}
      onSave={() => undefined}
      onCancel={() => setSession({ conversationId })}
    />
  );
}
