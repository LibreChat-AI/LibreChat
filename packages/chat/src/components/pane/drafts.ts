import { Constants } from 'librechat-data-provider';
import type { DraftBuffer, SentDraft } from '../composer/draft';
import { createDraft } from '../composer/draft';

/** Where unsent text is kept, such as `sessionStorage`. */
export type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Whether the reader typed the text, the host set it, or the reader changed what the host set. */
export type DraftSource = 'typed' | 'set' | 'edited';

/** One controller's unsent text: the open chat's, in memory and, when the host gives a storage,
 *  kept there for each chat. */
export type Drafts = DraftBuffer & {
  /** Puts the host's own text in the field. */
  prefill(text: string): void;
  /** Where the text of the turn the composer sent last came from. */
  source(): DraftSource;
  /** Reads the chat's stored text, for the account a panel attached with. Text the host set
   *  before that stays. */
  attach(session: string, conversationId: string | null): void;
  /** Whether the server runs the turn the composer sent last. If so its text is no longer kept;
   *  else it is back in the field. */
  settle(accepted: boolean): void;
  /** Writes what is waiting to be written. */
  flush(): void;
  /** Another chat opened: its own text replaces the last one's. */
  open(conversationId: string | null): void;
  /** The open chat was given its id, which its text now goes by. */
  rename(conversationId: string): void;
  /** Another account: nothing in memory reaches it. Stored text stays with the last one. */
  forget(): void;
};

/** How long typing pauses before its text is stored. */
const PAUSE_MS = 400;

const keyOf = (session: string, conversationId: string | null) =>
  `librechat:draft:v1:${encodeURIComponent(session)}:${encodeURIComponent(conversationId ?? Constants.NEW_CONVO)}`;

export function createDrafts(storage?: DraftStorage): Drafts {
  let session: string | undefined;
  let chat: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** A storage may be full, blocked or gone: the text then lives in memory alone. */
  const attempt = <T>(run: (store: DraftStorage, key: string) => T): T | undefined => {
    if (!storage || session === undefined) {
      return undefined;
    }
    try {
      return run(storage, keyOf(session, chat));
    } catch {
      return undefined;
    }
  };
  const flush = () => {
    if (timer === undefined) {
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    const text = buffer.getUnsent();
    attempt((store, key) =>
      text.trim() === '' ? store.removeItem(key) : store.setItem(key, text),
    );
  };
  const schedule = () => {
    if (!storage || session === undefined) {
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(flush, PAUSE_MS);
  };
  const buffer = createDraft(schedule);
  let sent: SentDraft | undefined;
  let source: DraftSource = 'typed';
  const load = () => {
    source = 'typed';
    buffer.reset(attempt((store, key) => store.getItem(key)) ?? '');
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    ...buffer,
    flush,
    setText(text) {
      /* Text written over an emptied field is the reader's own. */
      source = source === 'typed' || buffer.getText() === '' ? 'typed' : 'edited';
      buffer.setText(text);
    },
    prefill(text) {
      source = text === '' ? 'typed' : 'set';
      buffer.setText(text);
    },
    source: () => source,
    attach(next, conversationId) {
      session = next;
      chat = conversationId;
      if (buffer.getUnsent() === '') {
        load();
      } else {
        schedule();
      }
    },
    take() {
      /* Stored before the field empties, so closing the page now loses nothing. */
      schedule();
      flush();
      const taken = buffer.take();
      const held: SentDraft = {
        text: taken.text,
        settle(accepted) {
          taken.settle(accepted);
          flush();
        },
      };
      sent = held;
      return {
        text: held.text,
        /* The composer knows a turn that could not go out. What came of one that did is the
           transcript's to say, which can be later. */
        settle(accepted) {
          if (!accepted) {
            held.settle(false);
          }
        },
      };
    },
    settle: (accepted) => sent?.settle(accepted),
    open(conversationId) {
      flush();
      chat = conversationId;
      load();
    },
    rename(conversationId) {
      clearTimeout(timer);
      attempt((store, key) => store.removeItem(key));
      chat = conversationId;
      schedule();
      flush();
    },
    forget() {
      clearTimeout(timer);
      timer = undefined;
      session = undefined;
      chat = null;
      source = 'typed';
      buffer.reset('');
    },
  };
}
