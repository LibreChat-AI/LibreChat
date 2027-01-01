/**
 * Notes in this tab that a visual is running. One whose script never ends can stop the whole tab in
 * some browsers, at its start or later. Its note is still there after a reload, and it then waits
 * until a person starts it.
 */
const PREFIX = 'visual:';

const using = <T>(work: (storage: Storage) => T): T | undefined => {
  try {
    return work(window.sessionStorage);
  } catch {
    /** A browser may refuse storage. Then there are no notes, and everything starts. */
    return undefined;
  }
};

/** A visual by its chat, its message and its position there. */
export const noteKey = (...parts: (string | number)[]): string => PREFIX + parts.join(':');

export const hasNote = (key: string): boolean =>
  using((storage) => storage.getItem(key) !== null) === true;

/** Leaves the note, and answers with what takes it away again, unless it `isKept`. Leaving the page
 *  does so too. It is away while the tab is hidden, where a phone may drop the page without a word. */
export function leaveNote(key: string, isKept: () => boolean = () => false): () => void {
  const put = () => using((storage) => storage.setItem(key, '1'));
  const take = () => {
    if (!isKept()) {
      using((storage) => storage.removeItem(key));
    }
  };
  const follow = () => (document.visibilityState === 'visible' ? put() : take());
  const remove = () => {
    window.removeEventListener('pagehide', remove);
    document.removeEventListener('visibilitychange', follow);
    take();
  };
  put();
  window.addEventListener('pagehide', remove);
  document.addEventListener('visibilitychange', follow);
  return remove;
}
