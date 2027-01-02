import { createElement, useCallback, useContext, useEffect, useRef } from 'react';
import { request } from 'librechat-data-provider';
import { atom, useAtomValue, useSetAtom, useStore } from 'jotai';
import { UNSAFE_DataRouterContext, useBlocker } from 'react-router-dom';
import type { BlockerFunction } from 'react-router-dom';
import type { RefObject } from 'react';

/**
 * Asks, then calls `go`. An editor that must let go of its edits by hand passes `drop` to `go`,
 * and it runs only once every other editor has let the move happen as well.
 */
type LeaveGuard = (
  go: (drop?: () => void) => void,
  onCancel?: () => void,
  reason?: 'restore',
  provider?: Set<symbol>,
) => void;

interface GuardEntry {
  id: symbol;
  guard: LeaveGuard;
  /** Mounted in the active sidebar section, so opening another section drops it. */
  panel: boolean;
  /** Names a form that moves within its editor can replace, so such a move asks only it. */
  form?: string;
  /** A running save carries every edit, so replacing the form or signing out loses none. */
  sending?: boolean;
}

interface RouterBlockerEntry {
  id: symbol;
  shouldBlock: BlockerFunction;
  guard: LeaveGuard;
}

const shortcutForms = new Map<
  RefObject<HTMLFormElement | null>,
  { busy: boolean; focusOnly: boolean; scope?: RefObject<HTMLElement | null> }
>();

// Resolve ownership once. Submitting can move focus before the same key reaches another listener.
function onSave(event: KeyboardEvent) {
  if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 's') {
    return;
  }
  event.preventDefault();
  const active = document.activeElement;
  const forms = Array.from(shortcutForms);
  const owner =
    forms.find(([ref, { scope }]) => (scope?.current ?? ref.current)?.contains(active)) ??
    forms
      .reverse()
      .find(([ref, options]) => ref.current && (!options.focusOnly || forms.length === 1));
  if (!owner || owner[1].busy) {
    return;
  }

  const form = owner[0].current;
  if (!form || form.closest('[inert], [aria-hidden="true"]')) {
    return;
  }
  // A portaled dialog can own focus without registering a save shortcut of its own.
  const layer =
    active?.closest('[role="dialog"], [role="alertdialog"], dialog[open]') ??
    document.querySelector(
      ':is([role="dialog"], [role="alertdialog"], dialog[open]):not([hidden], [aria-hidden="true"], [data-state="closed"])',
    );
  if (!layer || layer.contains(form)) {
    form.requestSubmit();
  }
}

/** Saves the form on Ctrl+S or Cmd+S, scoped to the active editor when multiple forms are mounted. */
export function useSaveShortcut(
  form: RefObject<HTMLFormElement | null>,
  enabled: boolean,
  /** A save in flight: the key is still taken from the browser, but submits nothing more,
   *  since `requestSubmit` would bypass the disabled Save button and send it twice. */
  busy = false,
  /** In a split view the secondary editor only handles shortcuts in its own section. */
  focusOnly = false,
  scope?: RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    if (!enabled) {
      return;
    }
    shortcutForms.set(form, { busy, focusOnly, scope });
    window.addEventListener('keydown', onSave);
    return () => {
      shortcutForms.delete(form);
      if (!shortcutForms.size) {
        window.removeEventListener('keydown', onSave);
      }
    };
  }, [busy, enabled, focusOnly, form, scope]);
}

// Each registered editor consumes its own approval on the first unload.
// Dialogs without a leave guard always keep the browser's question.
let approved = new Set<symbol>();

export function leaveForProvider(url: string, guard: LeaveGuard | null) {
  const asked = new Set<symbol>();
  const go = () => {
    approved = asked;
    setTimeout(() => asked.clear(), 1000);
    try {
      window.location.assign(url);
    } catch (error) {
      asked.clear();
      throw error;
    }
  };
  if (guard) guard(go, undefined, undefined, asked);
  else go();
}

export function useUnloadGuard(active: boolean, guardId?: symbol) {
  useEffect(() => {
    if (!active) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (guardId && approved.delete(guardId)) return;
      if (!request.isAuthRedirectInProgress?.()) event.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      if (guardId) approved.delete(guardId);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [active, guardId]);
}

const leaveGuardStackAtom = atom<GuardEntry[]>([]);
const routerBlockerStackAtom = atom<RouterBlockerEntry[]>([]);
const leaveGuardOverrideAtom = atom<{ guard: LeaveGuard } | null>(null);
const leaveHistoryHostCountAtom = atom(0);

const fallbackBlockerLeaderAtom = atom((get) => {
  const blockers = get(routerBlockerStackAtom);
  if (blockers.length > 0) {
    return blockers[blockers.length - 1].id;
  }
  const leaves = get(leaveGuardStackAtom);
  return leaves.length > 0 ? leaves[leaves.length - 1].id : null;
});

function composeGuardList(guards: readonly LeaveGuard[]): LeaveGuard | null {
  if (guards.length === 0) {
    return null;
  }
  return (go, onCancel, reason, provider) => {
    const drops: Array<() => void> = [];
    const run = (index: number) => {
      if (index < 0) {
        drops.forEach((drop) => drop());
        go();
        return;
      }
      guards[index](
        (drop) => {
          if (drop) {
            drops.push(drop);
          }
          run(index - 1);
        },
        onCancel,
        reason,
        provider,
      );
    };
    run(guards.length - 1);
  };
}

function composeGuards(entries: readonly GuardEntry[]): LeaveGuard | null {
  const ask = composeGuardList(entries.map((entry) => entry.guard));
  if (!ask) return null;
  return (go, cancel, reason, provider) => {
    if (provider) for (const entry of entries) provider.add(entry.id);
    ask(go, cancel, reason, provider);
  };
}

type LeaveGuardUpdate = LeaveGuard | null | ((prev: LeaveGuard | null) => LeaveGuard | null);

/**
 * Asks before an editor with unsaved edits is left by a route change made outside it, such as
 * the sidebar opening another section. Open editors register with `useRegisterLeaveGuard` so
 * simultaneous full-page and panel editors compose without clobbering one another; direct writes
 * remain supported for legacy callers and tests. `null` while nothing is unsaved.
 */
export const leaveGuardAtom = atom<LeaveGuard | null, [LeaveGuardUpdate], void>(
  (get) => {
    const override = get(leaveGuardOverrideAtom);
    if (override != null) {
      return override.guard;
    }
    return composeGuards(get(leaveGuardStackAtom));
  },
  (get, set, next) => {
    const current = get(leaveGuardOverrideAtom)?.guard ?? null;
    const resolved =
      typeof next === 'function'
        ? (next as (prev: LeaveGuard | null) => LeaveGuard | null)(current)
        : next;
    set(leaveGuardOverrideAtom, resolved != null ? { guard: resolved } : null);
  },
);

/**
 * Registers an editor's unsaved-changes guard while `active` is true, without clobbering sibling
 * editors. Returns the entry id for `LeaveHistoryGuard` and `useAskOtherLeaveGuards`. An editor
 * rendered inside a sidebar section passes `panel`, so opening another section asks it too, and
 * one whose form other content can replace names it with `form`, for `useAskBeforeReplacing`.
 * `sending` says a running save holds all of its edits.
 */
export function useRegisterLeaveGuard(
  active: boolean,
  guard: LeaveGuard,
  { panel = false, form, sending }: { panel?: boolean; form?: string; sending?: boolean } = {},
): symbol {
  const idRef = useRef<symbol>(Symbol('leave-guard'));
  const setStack = useSetAtom(leaveGuardStackAtom);
  useEffect(() => {
    if (!active) {
      return;
    }
    const id = idRef.current;
    setStack((prev) => [
      ...prev.filter((entry) => entry.id !== id),
      { id, guard, panel, form, sending },
    ]);
    return () => setStack((prev) => prev.filter((entry) => entry.id !== id));
  }, [active, guard, panel, form, sending, setStack]);
  return idRef.current;
}

/**
 * Runs every registered leave guard EXCEPT `excludeId` before executing `go`.
 * Used when an editor already prompted for its own unsaved changes (for example, Save and leave
 * on Expand) and now needs any other dirty editor (such as a full-page editor) to confirm before
 * navigating away.
 */
export function useAskOtherLeaveGuards(excludeId: symbol) {
  const stack = useAtomValue(leaveGuardStackAtom);
  const override = useAtomValue(leaveGuardOverrideAtom);
  return useCallback(
    (go: () => void) => {
      if (override != null) {
        override.guard(go);
        return;
      }
      const others = stack.filter((entry) => entry.id !== excludeId);
      const composed = composeGuards(others);
      if (composed != null) {
        composed(go);
      } else {
        go();
      }
    },
    [stack, override, excludeId],
  );
}

/**
 * Registers a custom React Router transition blocker (for example Playground's unsaved-edit
 * confirmation on any pathname/search change) into the single app-root blocker so it composes
 * cleanly with `useRegisterLeaveGuard` editors instead of superseding them.
 */
export function useRegisterRouterBlocker(
  active: boolean,
  shouldBlock: BlockerFunction,
  guard: LeaveGuard,
): symbol {
  const idRef = useRef<symbol>(Symbol('router-blocker'));
  const setStack = useSetAtom(routerBlockerStackAtom);
  useEffect(() => {
    if (!active) {
      return;
    }
    const id = idRef.current;
    setStack((prev) => [...prev.filter((entry) => entry.id !== id), { id, shouldBlock, guard }]);
    return () => setStack((prev) => prev.filter((entry) => entry.id !== id));
  }, [active, shouldBlock, guard, setStack]);
  return idRef.current;
}

function ActiveHistoryBlocker() {
  const leaveStack = useAtomValue(leaveGuardStackAtom);
  const blockerStack = useAtomValue(routerBlockerStackAtom);
  const override = useAtomValue(leaveGuardOverrideAtom);
  const leaveStackRef = useRef(leaveStack);
  leaveStackRef.current = leaveStack;
  const blockerStackRef = useRef(blockerStack);
  blockerStackRef.current = blockerStack;
  const overrideRef = useRef(override);
  overrideRef.current = override;
  const blockedGuardRef = useRef<LeaveGuard | null>(null);

  const blocker = useBlocker((args) => {
    const matching: LeaveGuard[] = [];
    for (const entry of blockerStackRef.current) {
      if (entry.shouldBlock(args)) {
        matching.push(entry.guard);
      }
    }
    if (args.historyAction === 'POP') {
      const activeOverride = overrideRef.current;
      if (activeOverride != null) {
        matching.push(activeOverride.guard);
      } else {
        for (const entry of leaveStackRef.current) {
          matching.push(entry.guard);
        }
      }
    }
    if (matching.length === 0) {
      return false;
    }
    blockedGuardRef.current = composeGuardList(matching);
    return true;
  });
  const blockerRef = useRef(blocker);
  blockerRef.current = blocker;
  const handledRef = useRef<typeof blocker | null>(null);

  useEffect(() => {
    if (blocker.state !== 'blocked') {
      handledRef.current = null;
      blockedGuardRef.current = null;
      return;
    }
    if (handledRef.current === blocker) {
      return;
    }
    handledRef.current = blocker;
    const guard = blockedGuardRef.current;
    if (guard == null) {
      blocker.proceed();
      return;
    }
    const active = blocker;
    guard(
      () => {
        if (blockerRef.current === active && active.state === 'blocked') {
          active.proceed();
        }
      },
      () => {
        if (blockerRef.current === active && active.state === 'blocked') {
          active.reset();
        }
      },
    );
  }, [blocker]);

  return null;
}

/**
 * App-root history blocker mounted once in `RootLayout` so browser Back/Forward and custom
 * router blockers always stay bound to one stable `useBlocker` instance across transitions.
 */
export function LeaveHistoryHost() {
  const dataRouter = useContext(UNSAFE_DataRouterContext);
  const setCount = useSetAtom(leaveHistoryHostCountAtom);
  useEffect(() => {
    if (dataRouter == null) {
      return;
    }
    setCount((n) => n + 1);
    return () => setCount((n) => Math.max(0, n - 1));
  }, [dataRouter, setCount]);

  if (dataRouter == null) {
    return null;
  }
  return createElement(ActiveHistoryBlocker);
}

/**
 * Fallback history blocker for isolated embeds/tests without `LeaveHistoryHost`.
 * No-ops whenever `LeaveHistoryHost` is mounted so React Router always has one blocker.
 */
export function LeaveHistoryGuard({ guardId }: { guardId: symbol }) {
  const dataRouter = useContext(UNSAFE_DataRouterContext);
  const hostCount = useAtomValue(leaveHistoryHostCountAtom);
  const leaderId = useAtomValue(fallbackBlockerLeaderAtom);
  if (dataRouter == null || hostCount > 0 || leaderId !== guardId) {
    return null;
  }
  return createElement(ActiveHistoryBlocker);
}

/**
 * Runs a move away from the page at once, or after the open editor's save-or-discard question
 * when it holds unsaved edits. For a control outside the editor, such as a row in the sidebar.
 */
export function useAskBeforeLeaving(reason?: 'restore') {
  const guard = useAtomValue(leaveGuardAtom);
  return useCallback(
    (go: () => void) => {
      if (guard) {
        if (reason) guard(go, undefined, reason);
        else guard(go);
      } else {
        go();
      }
    },
    [guard, reason],
  );
}

/**
 * Opens another sidebar section at once, or after the question of an unsaved editor inside the
 * current one, which the switch unmounts. An editor on the page stays open, so it is not asked.
 */
export function useAskBeforePanelSwitch() {
  const stack = useAtomValue(leaveGuardStackAtom);
  return useCallback(
    (go: () => void) => {
      const guard = composeGuards(stack.filter((entry) => entry.panel));
      if (guard) {
        guard(go);
      } else {
        go();
      }
    },
    [stack],
  );
}

/**
 * Asks the editors, or those of one `form`, whose edits no running save holds. The stack is read
 * when called, so an editor that has just dropped its edits is not asked again.
 */
function useAskUnsent(form?: string) {
  const store = useStore();
  return useCallback(
    (go: () => void, reason?: 'restore') => {
      const guard = composeGuards(
        store
          .get(leaveGuardStackAtom)
          .filter((entry) => !entry.sending && (form == null || entry.form === form)),
      );
      if (guard) {
        guard(go, undefined, reason);
      } else {
        go();
      }
    },
    [store, form],
  );
}

/**
 * Puts other content into the form named `form` at once, or after its editor's question when it
 * holds unsaved edits. Other editors stay as they are, so they are not asked.
 */
export function useAskBeforeReplacing(form: string) {
  return useAskUnsent(form);
}

/** Signs out at once, or after the question of each editor that holds unsaved edits. */
export function useAskBeforeSigningOut() {
  return useAskUnsent();
}
