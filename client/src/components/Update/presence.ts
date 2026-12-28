import { Time } from 'librechat-data-provider';

export interface Presence {
  /** One reply came in: from another version, or from the one this tab runs. */
  seen: (foreign: boolean, eager?: boolean) => void;
  reset: () => void;
}

/**
 * Decides when another version has really taken over. While servers with different versions answer
 * in turns, this tab's own version keeps coming back, so a change counts only once the other side
 * has been the only one to answer for `delay`. The way back, after a rollback, follows the same
 * rule. `eager` counts from the last reply of the tab's own version instead of from now, for a page
 * that has asked nothing for a while.
 */
export function createPresence(
  onChange: (foreign: boolean) => void,
  delay: number = Time.ONE_MINUTE,
): Presence {
  let foreign = false;
  let ownAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };

  const flip = () => {
    timer = undefined;
    foreign = !foreign;
    onChange(foreign);
  };

  return {
    seen(next, eager = false) {
      if (!next) {
        ownAt = Date.now();
      }
      if (next === foreign) {
        cancel();
        return;
      }
      const quick = next && eager;
      if (timer != null && !quick) {
        return;
      }
      cancel();
      timer = setTimeout(flip, quick ? Math.max(0, ownAt + delay - Date.now()) : delay);
    },
    reset() {
      cancel();
      ownAt = Date.now();
      if (foreign) {
        flip();
      }
    },
  };
}
