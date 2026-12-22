import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { atom, useAtom } from 'jotai';
import { Constants } from 'librechat-data-provider';
import { Alert, Button, useLocalize } from '@librechat/client';
import type { TConversation, TFeedback, TMessage } from 'librechat-data-provider';
import type { KeyboardEvent, Provider, ReactElement } from 'react';
import type { PrimitiveAtom } from 'jotai';
import type { MessageBodySlotProps } from '../../react/messages/host';
import type { ChatFailureCause } from '../../core/errors/cause';
import type { Disclosure } from '../../react/parts/disclosure';
import type { ToolbarAction } from '../messages/HoverButtons';
import type { ChatAction } from './events';
import type { Carried } from './rerun';
import { useMessagePartsHost } from '../../react/host';
import { causeKeys } from '../../core/errors/cause';
import { EditorSurface } from '../messages/Editor';
import Container from '../parts/Container';

/** A per-message action of the panel's rows. */
export type MessageAction = 'copy' | 'edit' | 'regenerate' | 'continue' | 'feedback' | 'siblings';

/**
 * The per-message actions the panel's rows offer. Absent or `true`: every action LibreChat's chat
 * view offers that the panel supports. `false`: none, for read-only rows. An object turns single
 * actions off by setting them to `false`; an action it leaves out stays on.
 */
export type MessageActions = boolean | Partial<Record<MessageAction, boolean>>;

const every: readonly MessageAction[] = [
  'copy',
  'edit',
  'regenerate',
  'continue',
  'feedback',
  'siblings',
];

/** The actions a `messageActions` value turns on. */
export function resolveMessageActions(actions: MessageActions = true): ReadonlySet<MessageAction> {
  if (actions === true) {
    return new Set(every);
  }
  if (actions === false) {
    return new Set();
  }
  return new Set(every.filter((action) => actions[action] !== false));
}

/** The toolbar controls a row leaves out, for the actions turned off and those it cannot run. */
export function withheldControls(
  offered: ReadonlySet<MessageAction>,
  editable: boolean,
): ReadonlySet<ToolbarAction> {
  const withheld = new Set<ToolbarAction>();
  if (!offered.has('copy')) withheld.add('copy');
  if (!offered.has('regenerate')) withheld.add('regenerate');
  if (!offered.has('continue')) withheld.add('continue');
  if (!offered.has('edit') || !editable) withheld.add('edit');
  return withheld;
}

/** An edited prompt the server did not run, because it failed or the reader stopped it. */
export type Unsent = {
  messageId: string;
  text: string;
  stopped: boolean;
  cause?: ChatFailureCause;
};

/** Holds that edit for its editor, which has left the page by the time the server answers. */
export const createUnsent = (): PrimitiveAtom<Unsent | null> => atom<Unsent | null>(null);

const noUnsent = createUnsent();

/** What a row of the panel acts through. */
export type RowActions = {
  /** The conversation the rows belong to, as the toolbar reads it. */
  conversation: TConversation;
  offered: ReadonlySet<MessageAction>;
  /** Toolbar controls a prompt row (`prompt`) and a reply row (`reply`) leave out. */
  withheld: { prompt: ReadonlySet<ToolbarAction>; reply: ReadonlySet<ToolbarAction> };
  /** Whether a turn is running or the transcript is catching up, which holds every rerun. */
  busy: boolean;
  /** The message the visible branch ends at. */
  getTail: () => string | undefined;
  /** Every message the transcript holds, read when an action needs them. */
  getMessages: () => TMessage[];
  regenerate?: (messageId: string) => void;
  /** Continues a reply that ended before it was finished. */
  continue?: (messageId: string) => void;
  /** Sends `text` as a new prompt under `parentMessageId`, carrying what `source` held. Calls `back`
   *  if the server does not run it. */
  rerun?: (
    text: string,
    parentMessageId: string,
    source: Carried,
    back: (stopped: boolean, cause?: ChatFailureCause) => void,
  ) => void;
  unsent: PrimitiveAtom<Unsent | null>;
  /** Saves new text for a prompt; rejects when the server refused it. */
  save?: (message: TMessage, text: string) => Promise<void>;
  /** Rates a reply, or clears its rating. Absent where the deployment turned ratings off. */
  rate?: (message: TMessage, feedback: TFeedback | undefined) => Promise<boolean>;
  /** The ratings the server stored since the rows loaded, by message id. */
  ratings: ReadonlyMap<string, { feedback: TFeedback | undefined }>;
  /** Tells the host what the reader did with a message. */
  note: (
    message: TMessage,
    action: ChatAction['action'],
    feedback?: Pick<ChatAction, 'rating' | 'hasText'>,
  ) => void;
  /** Tells the host what the reader opened or closed in a reply. */
  disclose: (message: TMessage, disclosure: Disclosure) => void;
};

const RowActionsContext = createContext<RowActions | null>(null);

export const RowActionsProvider: Provider<RowActions | null> = RowActionsContext.Provider;

/** The actions of the nearest panel, or `null` outside one. */
export function useRowActions(): RowActions | null {
  return useContext(RowActionsContext);
}

const noMessages = (): TMessage[] | undefined => undefined;

/** The transcript's messages for the toolbar, which checks a reply has a prompt to rerun. */
export function useRowMessages(): () => TMessage[] | undefined {
  return useRowActions()?.getMessages ?? noMessages;
}

/**
 * A prompt opened for editing in the panel: LibreChat's editor, whose Save writes the new text in
 * place and whose rerun sends it as a new branch of the conversation beside the original.
 */
export function PromptEditor({ text, message, enterEdit }: MessageBodySlotProps): ReactElement {
  const localize = useLocalize();
  const actions = useRowActions();
  const direction = useMessagePartsHost().useChatDirection();
  const field = useRef<HTMLTextAreaElement | null>(null);
  const saveRef = useRef<HTMLButtonElement | null>(null);
  const rerunRef = useRef<HTMLButtonElement | null>(null);
  const { messageId } = message;
  const [unsent, setUnsent] = useAtom(actions?.unsent ?? noUnsent);
  const own = unsent?.messageId === messageId ? unsent : undefined;
  const [draft, setDraft] = useState(own?.text ?? text);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const node = field.current;
    if (node) {
      node.focus();
      node.setSelectionRange(node.value.length, node.value.length);
    }
  }, []);

  const busy = actions?.busy === true;
  const dirty = draft !== text;
  const sendable = draft.trim().length > 0 || (message.files?.length ?? 0) > 0;
  const forget = () => setUnsent((held) => (held?.messageId === messageId ? null : held));
  const close = () => {
    forget();
    enterEdit(true);
  };

  const save = async () => {
    if (!actions?.save || !dirty || !sendable || saving) {
      return;
    }
    setFailed(false);
    forget();
    setSaving(true);
    try {
      await actions.save(message, draft);
      close();
    } catch {
      setFailed(true);
      setSaving(false);
    }
  };

  /** Started at once, as LibreChat's editor does: the new branch streams into the thread. The editor
   *  opens again on the edit if the server does not run it. */
  const rerun = () => {
    if (!actions?.rerun || busy || saving || (dirty && !sendable)) {
      return;
    }
    const parent = message.parentMessageId ?? Constants.NO_PARENT;
    close();
    actions.rerun(draft, parent, message, (stopped, cause) => {
      setUnsent({ messageId, text: draft, stopped, cause });
      enterEdit(false);
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      rerunRef.current?.click();
    }
    if (event.key === 's' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      saveRef.current?.click();
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  };

  const refusal = own?.cause ? causeKeys[own.cause] : 'com_ui_composer_send_failed';
  const canRerun = actions?.rerun != null;
  const canSave = actions?.save != null;
  return (
    <Container message={message}>
      <EditorSurface
        label={localize('com_ui_edit_message')}
        localize={localize}
        header={
          (failed || (own && !own.stopped)) && (
            <Alert variant="error">
              {localize(failed ? 'com_ui_save_message_error' : refusal)}
            </Alert>
          )
        }
        status={dirty ? localize('com_ui_unsaved_changes') : ''}
        fieldRef={field}
        saveButtonRef={saveRef}
        textarea={{
          value: draft,
          onChange: (event) => setDraft(event.target.value),
          onKeyDown,
          dir: direction,
          disabled: saving,
          'aria-keyshortcuts': [
            canRerun && 'Control+Enter Meta+Enter',
            canSave && 'Control+S Meta+S',
            'Escape',
          ]
            .filter(Boolean)
            .join(' '),
        }}
        saving={saving}
        saveDisabled={busy || saving || !dirty || !sendable}
        onCancel={close}
        onSave={canSave ? () => void save() : undefined}
        action={
          canRerun && (
            <Button
              ref={rerunRef}
              size="sm"
              variant="submit"
              disabled={busy || saving || (dirty && !sendable)}
              onClick={rerun}
            >
              {dirty ? localize('com_ui_update_rerun') : localize('com_ui_rerun')}
            </Button>
          )
        }
      />
    </Container>
  );
}
