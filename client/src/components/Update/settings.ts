import { Time } from 'librechat-data-provider';
import type { AppRevisionReply } from 'librechat-data-provider';
import type { Presence } from './presence';

/** The code the comparison was made against, and whether this tab's settings differ from it. */
export interface SettingsCheck {
  settings: string;
  differs: boolean;
}

export interface SettingsWatch {
  seen: (reply: AppRevisionReply) => void;
  /** The tab replaced values it had loaded, so what was found by comparing them is out of date. */
  changed: () => void;
  /** Another person's settings are about to load. */
  reset: () => void;
}

/**
 * A new settings code says that something changed on the server, not that it changes anything for
 * this person: a replaced API key gives a new code too. So an unknown code is answered with one
 * comparison, and only a real difference reaches `presence`. Comparisons are at least five
 * minutes apart and start at a random moment, so the tabs of a deployment do not all ask at once.
 */
export function createSettingsWatch(
  presence: Presence,
  check: () => Promise<SettingsCheck | null>,
  random: () => number = Math.random,
): SettingsWatch {
  const codes = new Map<string, boolean>();
  let ready = false;
  let session = 0;
  let nextAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const run = async () => {
    const started = session;
    nextAt = Date.now() + Time.FIVE_MINUTES;
    const result = await check().catch(() => null);
    if (started !== session) {
      return;
    }
    timer = undefined;
    if (result) {
      codes.set(result.settings, result.differs);
      presence.seen(result.differs);
    }
  };

  const schedule = () => {
    if (timer != null) {
      return;
    }
    const wait = Math.max(0, nextAt - Date.now()) + random() * Time.ONE_MINUTE;
    timer = setTimeout(run, wait);
  };

  /** A comparison with settings the tab no longer uses says nothing; the next reply asks again. */
  const drop = () => {
    clearTimeout(timer);
    timer = undefined;
    session += 1;
  };

  const forget = () => {
    codes.clear();
    drop();
  };

  return {
    changed: forget,
    seen({ settings, applied }) {
      if (settings == null) {
        return;
      }
      const differs = codes.get(settings);
      if (applied) {
        /** The first config is the starting point. A later one replaces it, but not the endpoints
         *  and models loaded beside it, so what was known no longer holds. */
        if (ready && differs !== false) {
          forget();
        } else {
          codes.set(settings, false);
        }
        ready = true;
        return;
      }
      if (!ready) {
        return;
      }
      if (differs == null) {
        schedule();
        return;
      }
      presence.seen(differs);
    },
    reset() {
      drop();
      ready = false;
      codes.clear();
      presence.reset();
    },
  };
}
