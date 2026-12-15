import { Constants } from 'librechat-data-provider';
import type { DraftBuffer, SentDraft } from '../composer/draft';
import { createDraft } from '../composer/draft';

/** Where unsent text is kept, such as `sessionStorage`. */
export type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** One controller's unsent text: the open chat's, in memory and, when the host gives a storage,
 *  kept there for each chat. */
export type Drafts = DraftBuffer & {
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
  const load = () => {
    buffer.reset(attempt((store, key) => store.getItem(key)) ?? '');
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    ...buffer,
    flush,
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
      sent = {
        text: taken.text,
        settle(accepted) {
          taken.settle(accepted);
          flush();
        },
      };
      return sent;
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
      buffer.reset('');
    },
  };
}
