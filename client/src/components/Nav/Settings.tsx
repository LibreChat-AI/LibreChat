import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { atom, useAtom } from 'jotai';
import type { SectionId, SettingsTab } from './Settings/types';

interface SettingsTarget {
  tab?: SettingsTab;
  section?: SectionId;
  trigger?: HTMLButtonElement | null;
}

export const settingsOpenAtom = atom(false);
const settingsTargetAtom = atom<SettingsTarget | null>(null);
export const openSettingsAtom = atom(null, (_get, set, target: SettingsTarget) => {
  set(settingsTargetAtom, target);
  set(settingsOpenAtom, true);
});

/** Keep settings lazy without tying its lifetime to a responsive account-menu trigger. */
const SettingsDialog = lazy(() => import('./Settings/Dialog'));

export default function Settings() {
  const [open, setOpen] = useAtom(settingsOpenAtom);
  const [target, setTarget] = useAtom(settingsTargetAtom);
  const [mounted, setMounted] = useState(open);
  /** The user reached for another control while Settings faded out. */
  const [movedOn, setMovedOn] = useState(false);
  const openRef = useRef(open);
  const prevOpenRef = useRef(open);
  const closingTriggerRef = useRef<HTMLButtonElement | null>(null);
  const focusFrameRef = useRef<number | null>(null);

  openRef.current = open;

  if (open && !mounted) {
    setMounted(true);
  }

  if (open && movedOn) {
    setMovedOn(false);
  }

  const cancelPendingFocus = useCallback(() => {
    if (focusFrameRef.current != null) {
      cancelAnimationFrame(focusFrameRef.current);
      focusFrameRef.current = null;
    }
  }, []);

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;

    if (open) {
      cancelPendingFocus();
      closingTriggerRef.current = null;
      return;
    }

    if (wasOpen && target != null) {
      closingTriggerRef.current = target.trigger ?? null;
      setTarget(null);
    }
  }, [open, target, setTarget, cancelPendingFocus]);

  /** If the user moves pointer or keyboard focus outside Settings while fading out, do not pull focus back. */
  useEffect(() => {
    if (open || !mounted) {
      return;
    }
    const cancelIfOutsidePortal = (event: Event) => {
      const node = event.target instanceof Element ? event.target : null;
      if (
        node &&
        node !== document.body &&
        node !== closingTriggerRef.current &&
        !node.closest('[data-headlessui-portal]')
      ) {
        closingTriggerRef.current = null;
        setMovedOn(true);
      }
    };
    document.addEventListener('pointerdown', cancelIfOutsidePortal, true);
    document.addEventListener('focusin', cancelIfOutsidePortal, true);
    return () => {
      document.removeEventListener('pointerdown', cancelIfOutsidePortal, true);
      document.removeEventListener('focusin', cancelIfOutsidePortal, true);
    };
  }, [open, mounted]);

  useEffect(
    () => () => {
      cancelPendingFocus();
      closingTriggerRef.current = null;
      setOpen(false);
      setTarget(null);
    },
    [setOpen, setTarget, cancelPendingFocus],
  );

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen && !openRef.current) {
        return;
      }
      if (!nextOpen) {
        closingTriggerRef.current = target?.trigger ?? closingTriggerRef.current;
        setTarget(null);
      }
      setOpen(nextOpen);
    },
    [setOpen, setTarget, target],
  );

  const handleAfterLeave = useCallback(() => {
    if (openRef.current) {
      return;
    }
    setMounted(false);
    // The lazy dialog may load after its opener's focus event, so its
    // focus history cannot always restore a shortcut on the first open.
    const trigger = closingTriggerRef.current;
    closingTriggerRef.current = null;
    if (trigger != null) {
      cancelPendingFocus();
      focusFrameRef.current = requestAnimationFrame(() => {
        focusFrameRef.current = null;
        if (!openRef.current && trigger.isConnected) {
          trigger.focus();
        }
      });
    }
  }, [cancelPendingFocus]);

  return mounted ? (
    <Suspense fallback={null}>
      <SettingsDialog
        open={open}
        restoreFocus={!movedOn}
        initialTab={target?.tab}
        initialSection={target?.section}
        onOpenChange={handleOpenChange}
        onAfterLeave={handleAfterLeave}
      />
    </Suspense>
  ) : null;
}
