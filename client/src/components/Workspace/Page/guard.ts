import { createElement, useCallback, useContext, useEffect, useRef } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import { UNSAFE_DataRouterContext, useBlocker } from 'react-router-dom';
import type { RefObject } from 'react';

type LeaveGuard = (go: () => void, onCancel?: () => void) => void;

interface GuardEntry {
  id: symbol;
  guard: LeaveGuard;
}

const shortcutForms = new Set<RefObject<HTMLFormElement | null>>();

/** Saves the form on Ctrl+S or Cmd+S, scoped to the active editor when multiple forms are mounted. */
export function useSaveShortcut(
  form: RefObject<HTMLFormElement | null>,
  enabled: boolean,
  /** A save in flight: the key is still taken from the browser, but submits nothing more,
   *  since `requestSubmit` would bypass the disabled Save button and send it twice. */
  busy = false,
) {
  useEffect(() => {
    if (!enabled) {
      return;
    }
    shortcutForms.add(form);
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        const current = form.current;
        if (current == null) {
          return;
        }
        const mounted = Array.from(shortcutForms)
          .map((ref) => ref.current)
          .filter((el): el is HTMLFormElement => el != null);
        const active = document.activeElement;
        const focused = active != null ? mounted.find((el) => el.contains(active)) : undefined;
        const owner = focused ?? mounted[mounted.length - 1];
        if (owner !== current) {
          return;
        }
        event.preventDefault();
        if (!busy) {
          current.requestSubmit();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      shortcutForms.delete(form);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [busy, enabled, form]);
}

/** Lets the browser ask before a reload or a closed tab would drop unsaved edits. */
export function useUnloadGuard(active: boolean) {
  useEffect(() => {
    if (!active) {
      return;
    }
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [active]);
}

const leaveGuardStackAtom = atom<GuardEntry[]>([]);
const leaveGuardOverrideAtom = atom<{ guard: LeaveGuard } | null>(null);
const leaveHistoryHostCountAtom = atom(0);

function composeGuards(entries: readonly GuardEntry[]): LeaveGuard | null {
  if (entries.length === 0) {
    return null;
  }
  if (entries.length === 1) {
    return entries[0].guard;
  }
  return (go: () => void, onCancel?: () => void) => {
    const run = (index: number) => {
      if (index < 0) {
        go();
        return;
      }
      entries[index].guard(() => run(index - 1), onCancel);
    };
    run(entries.length - 1);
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
 * editors. Returns the entry id for `LeaveHistoryGuard` and `useAskOtherLeaveGuards`.
 */
export function useRegisterLeaveGuard(active: boolean, guard: LeaveGuard): symbol {
  const idRef = useRef<symbol>(Symbol('leave-guard'));
  const setStack = useSetAtom(leaveGuardStackAtom);
  useEffect(() => {
    if (!active) {
      return;
    }
    const id = idRef.current;
    setStack((prev) => [...prev.filter((entry) => entry.id !== id), { id, guard }]);
    return () => setStack((prev) => prev.filter((entry) => entry.id !== id));
  }, [active, guard, setStack]);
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

function ActiveHistoryBlocker() {
  const composed = useAtomValue(leaveGuardAtom);
  const composedRef = useRef(composed);
  composedRef.current = composed;

  const blocker = useBlocker(
    ({ historyAction }) => composedRef.current != null && historyAction === 'POP',
  );
  const triggered = useRef(false);

  useEffect(() => {
    if (blocker.state !== 'blocked') {
      triggered.current = false;
      return;
    }
    if (triggered.current) {
      return;
    }
    triggered.current = true;
    const guard = composedRef.current;
    if (guard == null) {
      blocker.proceed();
      return;
    }
    guard(
      () => blocker.proceed(),
      () => blocker.reset(),
    );
  }, [blocker]);

  return null;
}

/**
 * App-root history blocker mounted once in `RootLayout` so browser Back/Forward always stays
 * bound to one stable `useBlocker` instance across stacked panel/page save transitions.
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
  const stack = useAtomValue(leaveGuardStackAtom);
  const isLeader = stack.length > 0 && stack[stack.length - 1].id === guardId;
  if (dataRouter == null || hostCount > 0 || !isLeader) {
    return null;
  }
  return createElement(ActiveHistoryBlocker);
}

/**
 * Runs a move away from the page at once, or after the open editor's save-or-discard question
 * when it holds unsaved edits. For a control outside the editor, such as a row in the sidebar.
 */
export function useAskBeforeLeaving() {
  const guard = useAtomValue(leaveGuardAtom);
  return useCallback(
    (go: () => void) => {
      if (guard) {
        guard(go);
      } else {
        go();
      }
    },
    [guard],
  );
}
