/**
 * Notes in this tab that a visual is starting. One whose script never ends can stop the whole tab in
 * some browsers. Its note is still there after a reload, and it then waits until a person starts it.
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
 *  does so too. */
export function leaveNote(key: string, isKept: () => boolean = () => false): () => void {
  const remove = () => {
    window.removeEventListener('pagehide', remove);
    if (!isKept()) {
      using((storage) => storage.removeItem(key));
    }
  };
  using((storage) => storage.setItem(key, '1'));
  window.addEventListener('pagehide', remove);
  return remove;
}
