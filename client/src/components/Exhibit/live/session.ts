import { dataService } from 'librechat-data-provider';
import type { TArtifactLive, TLiveAnswer, TLiveCode, TLiveQuestion } from 'librechat-data-provider';
import type { AnswerCall, PageReply } from './desk';
import type { BrowserAnswer } from './browser';
import type { Memory } from './memory';
import { beginEra, createCaller, currentEra, FRESH_MS } from './caller';
import { artifactError } from '~/data-provider/Exhibits/errors';
import { checkBrowser } from './browser';

/** Repeating these brings nothing until the person or the page has changed something. */
const FINAL = new Set<TLiveCode>([
  'off',
  'declined',
  'not_allowed',
  'invalid_params',
  'needs_connection',
  'sign_in',
  'too_large',
]);
/** So that a page cannot tell quickly that a person has none of the servers. */
const NOTHING_TO_ASK_MS = 1_000;

export interface LiveState {
  browser: 'checking' | BrowserAnswer;
  /** `foreign`: another person has signed in meanwhile, in another tab. */
  end?: 'off' | 'foreign';
  /** The calls that had no result the last time, by name. */
  problems: ReadonlyMap<string, TLiveCode>;
  /** When the newest result on the page was read. */
  readAt?: number;
  /** What there is to allow, once somebody had to know. */
  question?: TLiveQuestion;
  /** `page`: calls are waiting for the answer. `person`: they want to see what they have allowed. */
  dialog?: 'page' | 'person';
}

export interface SessionDeps {
  page: { userId: string; artifactId: string; version: number };
  /** The origin that artifacts are served from. */
  origin: string;
  calls: TArtifactLive['calls'];
  /** Left out where live data is switched off. */
  settings?: { cacheSeconds: number; minRefreshSeconds: number };
  memory: Memory;
  /** Loads the page again. */
  reload: () => void;
  /** Whether a dialog may still open because the page asks for data. Else only the person opens it. */
  mayAsk?: () => boolean;
}

export interface LiveSession {
  answer: AnswerCall;
  subscribe: (listener: () => void) => () => void;
  read: () => LiveState;
  /** Loads the page with new data. `false`: everything on it was read a moment ago. */
  refresh: () => boolean;
  /** After something has changed outside, such as a new connection: begins from the start. */
  restart: () => void;
  checkAgain: () => Promise<void>;
  /** Opens the dialog for the person, whatever the page does. */
  review: () => void;
  /** Reads again what there is to allow. */
  ask: () => Promise<'asked' | 'off' | 'failed'>;
  /** `changed`: something is different now, and the new question has to be looked at first. */
  allow: (names: string[]) => Promise<'saved' | 'changed' | 'failed'>;
  /** Closes the dialog, if there is one. Calls that waited for it are refused. */
  dismiss: () => void;
  withdraw: () => Promise<boolean>;
}

/** The result, or the end of the signal, whichever is first. */
function orAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const leave = () => reject(signal.reason);
    if (signal.aborted) {
      leave();
      return;
    }
    signal.addEventListener('abort', leave, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', leave));
  });
}

/**
 * Whether exactly these calls are allowed, as far as the page's calls go. Nothing is known about a
 * missing one: what the person allowed for it earlier may still hold.
 */
const isKept = ({ isAnswered, offers, missing }: TLiveQuestion, names: string[]): boolean =>
  isAnswered &&
  missing.length === 0 &&
  offers.every(({ name, isAllowed }) => isAllowed === names.includes(name));

const refuse = (code: TLiveCode): PageReply => ({ answer: { ok: false, code } });

/** A page learns that something is needed first, and not what kind of sign-in the server has. */
const forPage = (answer: TLiveAnswer): TLiveAnswer =>
  answer.ok
    ? answer
    : { ok: false, code: answer.code === 'sign_in' ? 'needs_connection' : answer.code };

/** Whether asking again by itself is of no use. */
const isLast = (answer: TLiveAnswer): boolean =>
  !answer.ok && (answer.isFinal === true || FINAL.has(answer.code));

/**
 * One display of a live artifact: answers what its page asks for, and knows what the person has to
 * be told or asked. The page learns a code and nothing else.
 */
export function createSession({
  page,
  origin,
  calls,
  settings,
  memory,
  reload,
  mayAsk = () => true,
}: SessionDeps): LiveSession {
  const { artifactId, version } = page;
  const listeners = new Set<() => void>();
  let state: LiveState = {
    browser: 'checking',
    problems: new Map(),
    ...(!settings && { end: 'off' }),
  };
  const set = (change: Partial<LiveState>) => {
    state = { ...state, ...change };
    listeners.forEach((listener) => listener());
  };

  const lookAtBrowser = async (again?: boolean): Promise<BrowserAnswer> => {
    const browser = await checkBrowser(origin, again);
    set({ browser });
    return browser;
  };
  let browser = settings && lookAtBrowser();

  /** Names that are refused without asking the server again. */
  const refused = new Set<string>();
  /** Those among them whose server could not be looked at just now. Trying again can help. */
  const unknown = new Map<string, TLiveCode>();
  /** One dialog for each display: a page cannot open it again and again. */
  let hasAsked = false;
  let asking: Promise<void> | undefined;
  let closed: (() => void) | undefined;

  /**
   * The person has decided something, or it is not known whether that has arrived. What was read
   * before is not used again, and calls on their way are made anew, so that the server decides.
   */
  const startOver = () => {
    beginEra();
    memory.forget(artifactId);
  };

  /** Nothing of this person is shown to the one who has signed in since, nor decided by them. */
  const leaveToOther = () => {
    beginEra();
    memory.forget();
    set({ end: 'foreign' });
    close();
  };

  const refreshOf = (name: string): number | undefined => {
    const { refresh } = calls[name];
    return refresh && Math.max(refresh, settings?.minRefreshSeconds ?? 0);
  };

  const caller = createCaller({
    page,
    memory,
    maxAgeOf: (name) =>
      1_000 * Math.min(settings?.cacheSeconds ?? 0, refreshOf(name) ?? Number.MAX_SAFE_INTEGER),
    onEnd: (end) => {
      if (end.ok || end.code !== 'off') {
        return;
      }
      if ('isForeign' in end) {
        leaveToOther();
        return;
      }
      startOver();
      set({ end: 'off' });
    },
  });

  const note = (name: string, code?: TLiveCode, readAt = 0) => {
    const problems = new Map(state.problems);
    if (code) {
      problems.set(name, code);
    } else {
      problems.delete(name);
    }
    set({ problems, readAt: Math.max(readAt, state.readAt ?? 0) || undefined });
  };

  const inquire = async (): Promise<TLiveQuestion> => {
    const question = await dataService.getArtifactQuestion(artifactId, version);
    if (question.user !== page.userId) {
      leaveToOther();
      throw new Error('Another person is signed in');
    }
    return question;
  };
  const load = async (): Promise<TLiveQuestion> => {
    for (;;) {
      const before = currentEra();
      const question = await inquire();
      /** Else the person has decided meanwhile, and it may be from before that. */
      if (currentEra() === before) {
        set({ question });
        return question;
      }
    }
  };

  const refuseAll = () => {
    unknown.clear();
    Object.keys(calls).forEach((name) => refused.add(name));
  };

  /** What was not allowed, or could not be, is not asked for again. */
  const learn = ({ offers, missing }: TLiveQuestion) => {
    refused.clear();
    unknown.clear();
    offers.filter(({ isAllowed }) => !isAllowed).forEach(({ name }) => refused.add(name));
    missing.forEach(({ name, code }) => {
      refused.add(name);
      if (!FINAL.has(code)) {
        unknown.set(name, code);
      }
    });
  };

  /** Asks the person once, and resolves when they have answered or there is nothing to ask. */
  const askOnce = async (): Promise<void> => {
    const question = await load();
    /** They have answered in the other dialog while this was read. */
    if (hasAsked) {
      return;
    }
    hasAsked = true;
    if (question.isAnswered || !mayAsk()) {
      learn(question);
      await new Promise((resolve) =>
        setTimeout(resolve, question.offers.length === 0 ? NOTHING_TO_ASK_MS : 0),
      );
      return;
    }
    await new Promise<void>((resolve) => {
      closed = resolve;
      set({ dialog: 'page' });
    });
  };

  const close = () => {
    set({ dialog: undefined });
    closed?.();
    closed = undefined;
  };

  const restart = () => {
    hasAsked = false;
    refused.clear();
    unknown.clear();
    set({ problems: new Map(), question: undefined, end: settings ? undefined : 'off' });
    reload();
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read: () => state,

    async answer(call, signal) {
      if (!browser || (await orAborted(browser, signal)) !== 'able') {
        return refuse('off');
      }
      const { name } = call;
      if (!Object.hasOwn(calls, name)) {
        return refuse('not_allowed');
      }
      for (;;) {
        if (asking) {
          await orAborted(asking, signal);
        }
        if (state.end) {
          return refuse('off');
        }
        if (refused.has(name)) {
          /** Only the person learns more: the page must not know which servers they have. */
          note(name, unknown.get(name) ?? 'declined');
          return refuse('declined');
        }
        const before = currentEra();
        const { answer, at } = await caller.call(call, signal);
        /** Another request has found out meanwhile that nothing more may be shown. */
        if (state.end) {
          return refuse('off');
        }
        /** Decided by an older consent. The newest one counts, also for a result that is here. */
        if (currentEra() !== before) {
          continue;
        }
        const code = answer.ok ? undefined : answer.code;
        if (code === 'declined' && (!hasAsked || asking)) {
          asking ??= askOnce().finally(() => {
            asking = undefined;
          });
          try {
            await orAborted(asking, signal);
          } catch {
            signal.throwIfAborted();
            note(name, 'failed');
            return refuse('failed');
          }
          continue;
        }
        if (code === 'declined') {
          refused.add(name);
        }
        note(name, code, at);
        const refresh = isLast(answer) ? undefined : refreshOf(name);
        return { answer: forPage(answer), ...(refresh && { refresh }) };
      }
    },

    refresh() {
      const { problems, readAt } = state;
      const gone = memory.forget(artifactId, FRESH_MS);
      const isRecent = readAt !== undefined && Date.now() - readAt < FRESH_MS;
      if (gone === 0 && isRecent && problems.size === 0) {
        return false;
      }
      if (unknown.size > 0) {
        unknown.forEach((_code, name) => refused.delete(name));
        unknown.clear();
        /** There may be more to allow than the last time. */
        hasAsked = false;
      }
      set({ problems: new Map(), ...(state.end === 'off' && settings && { end: undefined }) });
      reload();
      return true;
    },

    restart,

    async checkAgain() {
      set({ browser: 'checking' });
      browser = lookAtBrowser(true);
      if ((await browser) === 'able') {
        restart();
      }
    },

    review() {
      if (!state.dialog) {
        set({ dialog: 'person', question: undefined });
      }
    },

    async ask() {
      try {
        await load();
        return 'asked';
      } catch (error) {
        return artifactError(error)?.code === 'live_disabled' ? 'off' : 'failed';
      }
    },

    async allow(names) {
      const { question, dialog } = state;
      if (!question) {
        return 'failed';
      }
      let saved: TLiveQuestion;
      try {
        saved = await dataService.answerArtifactQuestion(artifactId, version, {
          stamp: question.stamp,
          allow: names,
        });
      } catch (error) {
        startOver();
        const { code, question: next } = artifactError(error) ?? {};
        if (code === 'live_changed' && next?.user === page.userId) {
          set({ question: next });
          return 'changed';
        }
        /** It may have been saved all the same, and the person must not be told otherwise. */
        const now = await inquire().catch(() => undefined);
        /** The question stays as they see it, with what they have chosen. */
        if (!now || !isKept(now, names)) {
          return 'failed';
        }
        saved = now;
      }
      hasAsked = true;
      startOver();
      learn(saved);
      set({ question: saved });
      close();
      const isLess = question.offers.some(
        ({ name, isAllowed }) => isAllowed && !names.includes(name),
      );
      if (dialog === 'person' || isLess) {
        /** What was allowed before may be shown on the page. */
        set({ problems: new Map() });
        reload();
      }
      return 'saved';
    },

    dismiss() {
      if (state.dialog === 'page') {
        refuseAll();
      }
      close();
    },

    async withdraw() {
      try {
        const { isForeign } = await dataService.withdrawArtifactConsent(artifactId, page.userId);
        if (isForeign) {
          leaveToOther();
          return false;
        }
      } catch {
        return false;
      } finally {
        startOver();
      }
      /** They have just said no, so the page that loads again must not ask at once. */
      hasAsked = true;
      refuseAll();
      close();
      set({ problems: new Map(), question: undefined });
      reload();
      return true;
    },
  };
}
