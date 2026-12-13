import * as React from 'react';
import { X } from 'lucide-react';
import { JSX } from 'react/jsx-runtime';
import { cx } from 'class-variance-authority';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import type { FocusOutline } from './Focus';
import { usePortalContainer } from '../Providers/PortalContext';
import { focusOutlineVariants } from './Focus';
import { useExitOnUnmount } from './exit';
import { cn } from '~/utils';

const DialogDepthContext = React.createContext(0);

/** Current OGDialog nesting depth (0 when rendered outside any dialog). */
export const useDialogDepth = (): number => React.useContext(DialogDepthContext);

/**
 * Counts a dialog that is not an OGDialog, such as a Headless UI panel, as one dialog level, so
 * the popovers portaled out of it layer above it the way they do inside an OGDialog.
 */
export const DialogLayer = ({ children }: { children: React.ReactNode }): React.JSX.Element => {
  const depth = React.useContext(DialogDepthContext);
  return <DialogDepthContext.Provider value={depth + 1}>{children}</DialogDepthContext.Provider>;
};

/**
 * z-index for a portaled popover so it renders above the dialog it lives in.
 * Outside any dialog (depth 0) it falls back to a low default (50).
 */
export const usePopoverZIndex = (): number => {
  const depth = useDialogDepth();
  if (depth <= 0) {
    return 50;
  }
  const contentZIndex = 140 + (depth - 1) * 60;
  return contentZIndex + 10;
};

/**
 * What a body-portaled Radix popover needs to survive a modal dialog, or
 * `undefined` outside one — so a popover's own CSS layer (and any consumer
 * override of it) is left untouched everywhere else.
 *
 * Radix coordinates nested layers through module-level state, so it only
 * coordinates layers from the *same copy* of `react-dismissable-layer`. This
 * app has three: `react-dialog` is pinned at 1.0.2 (see PR 11023) while `react-select`
 * and `react-hover-card` resolve to their own newer copies. A popover therefore
 * never learns that the dialog disabled body pointer events, and never lifts
 * itself over the dialog — it opens behind an opaque overlay, inert.
 *
 * `pointer-events` mirrors what `DropdownPopup` already does for Ariakit menus
 * in the same situation; a click inside still reaches the dialog's own
 * "inside" check, because React portals bubble through the React tree.
 */
export const useNestedPopoverStyle = (): React.CSSProperties | undefined => {
  const depth = useDialogDepth();
  const zIndex = usePopoverZIndex();
  return depth > 0 ? { zIndex, pointerEvents: 'auto' } : undefined;
};

/** Radix dialog and popover content, which answer Escape through their own layers. Ariakit
 *  popovers carry `data-open` instead of `data-state`. */
const radixLayers = '[role="dialog"][data-state], [role="alertdialog"][data-state]';

/**
 * Whether Escape belongs to something inside the dialog rather than the dialog
 * itself: a trigger whose popover is open, focus inside the popup an open trigger
 * controls or inside a menu/listbox/combobox, or a tooltip. WCAG 2.1.1 wants those
 * dismissable on their own, so the first Escape closes them and the dialog stays put.
 */
const escapeBelongsToPopup = (ownerDocument: Document): boolean => {
  const activeElement = ownerDocument.activeElement;
  if (activeElement?.getAttribute('aria-expanded') === 'true') {
    return true;
  }
  /** A popup with a plain field in it, such as a multi-select's filter, is neither a listbox
   *  nor a combobox; its open trigger names it. Only a trigger that declares a popup counts: an
   *  expanded disclosure (a collapsible section) is part of the dialog. A Radix trigger names its
   *  dialog the same way, and that layer closes on Escape itself. */
  const triggers = ownerDocument.querySelectorAll(
    '[aria-expanded="true"][aria-haspopup]:not([aria-haspopup="false"])[aria-controls]',
  );
  for (const trigger of triggers) {
    const ids = trigger.getAttribute('aria-controls')?.split(/\s+/) ?? [];
    for (const id of ids) {
      const popup = ownerDocument.getElementById(id);
      if (popup?.contains(activeElement) && !popup.matches(radixLayers)) {
        return true;
      }
    }
  }
  const popovers = ownerDocument.querySelectorAll(
    '[role="menu"], [role="listbox"], [role="combobox"][aria-expanded="true"]',
  );
  for (const popover of popovers) {
    if (popover.contains(activeElement)) {
      return true;
    }
  }
  const tooltips = ownerDocument.querySelectorAll('.tooltip');
  for (const tooltip of tooltips) {
    if (tooltip.contains(activeElement)) {
      return true;
    }
  }
  return false;
};

/** Escapes a dialog marked handled only so that it stays open for the popup that owns focus. */
const heldEscapes = new WeakSet<Event>();

/**
 * Whether a dialog marked this Escape handled on behalf of a popup inside it. Ariakit ignores an
 * Escape that is already handled, so its popovers check here to close on it anyway
 * (`useHeldEscape`).
 */
export const isHeldEscape = (event: Event): boolean => heldEscapes.has(event);

const dialogEscapeHandlers = new WeakMap<HTMLElement, (event: KeyboardEvent) => void>();

/** Visual order can differ from registration order while portals mount or animate out. */
const frontmostDialog = (ownerDocument: Document): HTMLElement | null => {
  const stackOrder = (element: HTMLElement): number => {
    const zIndex = Number(ownerDocument.defaultView?.getComputedStyle(element).zIndex);
    return Number.isNaN(zIndex) ? 0 : zIndex;
  };
  return Array.from(
    ownerDocument.querySelectorAll<HTMLElement>(
      '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]',
    ),
  ).reduce<HTMLElement | null>(
    (highest, candidate) =>
      highest == null || stackOrder(candidate) >= stackOrder(highest) ? candidate : highest,
    null,
  );
};

/**
 * Radix routes Escape to the highest dismissable layer only, and a toast
 * registers one *above* whatever dialog is already open — so a status toast
 * on screen swallows the Escape that should have closed the dialog under
 * it, and the reader has to press it twice.
 *
 * A toast is transient status, not something the reader is working in, so
 * the frontmost dialog takes Escape back while one is up. This listener handles
 * only the toast case; native dialog callbacks also verify visual ownership.
 */
const takeEscape = (event: KeyboardEvent): void => {
  if (event.key !== 'Escape' || event.isComposing) {
    return;
  }
  /** Another layer already answered this Escape — a select inside the
   *  dialog closing its own listbox, say. Forcing the dialog shut on top
   *  of that would take the reader's work with it. */
  if (event.defaultPrevented) {
    return;
  }
  if (escapeBelongsToPopup(document)) {
    return;
  }
  /** Radix Toast's own `li`. Matched whatever its `data-state`, because a
   *  toast that has begun closing keeps its dismissable layer registered
   *  until the exit animation ends — and that layer is what takes the
   *  Escape. */
  if (document.querySelector('li[data-radix-collection-item]') == null) {
    return;
  }
  const frontmost = frontmostDialog(document);
  if (frontmost != null) dialogEscapeHandlers.get(frontmost)?.(event);
};

/** Dialog contents mounted on the page, open or closed. */
let mounted = 0;

/**
 * Keeps `takeEscape` on the document from the first dialog content to mount until the last
 * unmounts: one listener for the page. One per dialog ran on every key press for each dialog
 * mounted, and a thread mounts a closed dialog in every reply's toolbar.
 *
 * It is held while any dialog is mounted, not only while one is open, which keeps it ahead of
 * the listeners the page adds later. Radix answers a dialog's Escape in the capture phase,
 * before any of them, and this stands in for that answer: a listener that leaves an answered
 * Escape alone, as the mobile drawer's does, has to find it answered here too, or one key press
 * closes the dialog and the drawer under it.
 *
 * The count is the listener's own bookkeeping and nothing renders from it. It belongs to the
 * document, so it is kept here rather than in an atom, which would hold a listener per store.
 */
const listen = (): (() => void) => {
  if (mounted === 0) document.addEventListener('keydown', takeEscape);
  mounted += 1;
  return () => {
    mounted -= 1;
    if (mounted === 0) document.removeEventListener('keydown', takeEscape);
  };
};

/**
 * Registers a Radix dialog or alertdialog content element with the page-level
 * Escape coordinator (`dialogEscapeHandlers`, `frontmostDialog`, and the shared
 * toast fallback listener). Synchronous ref registration ensures Escape already
 * routes to a newly-mounted nested dialog before Radix `DismissableLayer`'s
 * `useEffect` transfers `isHighestLayer` away from the dialog underneath it.
 */
export function useDialogEscape<T extends HTMLElement = HTMLDivElement>({
  ref,
  onEscapeKeyDown,
  onClose,
}: {
  ref?: React.ForwardedRef<T>;
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
  onClose: () => void;
}): {
  contentRef: React.MutableRefObject<T | null>;
  composedRef: (node: T | null) => (() => void) | undefined;
  handleEscapeKeyDown: (event: KeyboardEvent) => void;
} {
  const contentRef = React.useRef<T | null>(null);
  const closeOnEscapeRef = React.useRef<(event: KeyboardEvent) => void>(() => undefined);
  closeOnEscapeRef.current = (event) => {
    onEscapeKeyDown?.(event);
    if (event.defaultPrevented) {
      return;
    }
    event.preventDefault();
    onClose();
  };

  const composedRef = React.useCallback(
    (node: T | null) => {
      if (contentRef.current != null) {
        dialogEscapeHandlers.delete(contentRef.current);
      }
      contentRef.current = node;
      if (node != null) {
        dialogEscapeHandlers.set(node, (event) => closeOnEscapeRef.current(event));
      }
      if (typeof ref !== 'function') {
        if (ref) {
          (ref as React.MutableRefObject<T | null>).current = node;
        }
        return undefined;
      }
      /** React 19 lets a callback ref return a teardown, and swallowing it
       *  here would strand a consumer's observers and listeners on a replaced
       *  node. Only a real function is passed on: React 18 warns about any
       *  other return value. */
      const cleanup: unknown = ref(node);
      if (typeof cleanup !== 'function') {
        return undefined;
      }
      return () => {
        if (node != null) {
          dialogEscapeHandlers.delete(node);
        }
        contentRef.current = null;
        (cleanup as () => void)();
      };
    },
    [ref],
  );

  React.useEffect(listen, []);

  /* Handle Escape key to prevent closing dialog if a tooltip or dropdown has focus
  (this is a workaround in order to achieve WCAG compliance which requires
  that our tooltips be dismissable with Escape key) */
  const handleEscapeKeyDown = React.useCallback(
    (event: KeyboardEvent) => {
      if (event.defaultPrevented) {
        return;
      }
      const content = contentRef.current;
      const ownerDocument = content?.ownerDocument ?? document;
      if (escapeBelongsToPopup(ownerDocument)) {
        event.preventDefault();
        heldEscapes.add(event);
        return;
      }

      const frontmost = frontmostDialog(ownerDocument);
      const closeFrontmost = frontmost && dialogEscapeHandlers.get(frontmost);
      if (frontmost != null && frontmost !== content) {
        closeFrontmost?.(event);
        event.preventDefault();
        return;
      }
      onEscapeKeyDown?.(event);
    },
    [onEscapeKeyDown],
  );

  return { contentRef, composedRef, handleEscapeKeyDown };
}

interface OGDialogProps extends DialogPrimitive.DialogProps {
  triggerRef?: React.RefObject<HTMLElement | null>;
  triggerRefs?: React.RefObject<HTMLElement | null>[];
}

const Dialog: React.ForwardRefExoticComponent<OGDialogProps & React.RefAttributes<HTMLDivElement>> =
  React.forwardRef<HTMLDivElement, OGDialogProps>(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    ({ children, triggerRef, triggerRefs, onOpenChange, ...props }, ref) => {
      const parentDepth = React.useContext(DialogDepthContext);
      const currentDepth = parentDepth + 1;

      const handleOpenChange = (open: boolean) => {
        if (!open && triggerRef?.current) {
          setTimeout(() => {
            triggerRef.current?.focus();
          }, 0);
        }
        if (triggerRefs?.length) {
          triggerRefs.forEach((ref) => {
            if (ref?.current) {
              setTimeout(() => {
                ref.current?.focus();
              }, 0);
            }
          });
        }
        onOpenChange?.(open);
      };

      return (
        <DialogDepthContext.Provider value={currentDepth}>
          <DialogPrimitive.Root {...props} onOpenChange={handleOpenChange}>
            {children}
          </DialogPrimitive.Root>
        </DialogDepthContext.Provider>
      );
    },
  );

const DialogTrigger: React.ForwardRefExoticComponent<
  DialogPrimitive.DialogTriggerProps & React.RefAttributes<HTMLButtonElement>
> = DialogPrimitive.Trigger;

/** Radix's portal, into the element a `PortalProvider` names where the caller names none. */
const DialogPortal: React.FC<DialogPrimitive.DialogPortalProps> = ({ container, ...props }) => {
  const fallback = usePortalContainer();
  return <DialogPrimitive.Portal container={container ?? fallback} {...props} />;
};

const DialogClose: React.ForwardRefExoticComponent<
  DialogPrimitive.DialogCloseProps & {
    focusOutline?: FocusOutline;
  } & React.RefAttributes<HTMLButtonElement>
> = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Close>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Close> & { focusOutline?: FocusOutline }
>(({ className, focusOutline, ...props }, ref) => (
  <DialogPrimitive.Close
    ref={ref}
    className={cx(focusOutlineVariants({ focusOutline }), className) || undefined}
    {...props}
  />
));
DialogClose.displayName = DialogPrimitive.Close.displayName;

/**
 * The scrim. `surface-overlay` is the theme's own scrim color, so a theme that
 * redefines it moves every OGDialog with it. The opacity is the theme's
 * `scrimOpacity` role, which defaults to 80% because that leaves the themes
 * whose overlay is black (dark, and both high-contrast
 * modes) rendering exactly as before, and puts the light theme's gray scrim at
 * 4.3:1 against the dialog it frames, past the 3:1 floor for a non-text
 * boundary, and between the two other dialog families' scrims. Exported so a
 * caller that has to animate its own backdrop, a shared-layout morph whose dim
 * outlives the dialog's mount, consumes this appearance instead of restating it
 * in feature code.
 */
export const DIALOG_SCRIM_CLASS = 'bg-scrim';

/** A scrim that is open and darkening the page. `data-leave` is a Headless UI backdrop on its
 *  way out, such as the Settings panel's, which takes part through `useScrim` as well. */
const shownScrims = '[data-scrim="shown"]:not([data-state="closed"]):not([data-leave])';

type Scrim = 'pending' | 'shown' | 'nested';

const isClosed = (element: HTMLElement): boolean =>
  element.getAttribute('data-state') === 'closed' || element.hasAttribute('data-leave');

/** Clear overlays, oldest first, that take over the scrim if the one painting it closes first. */
const waiting: Array<{ element: HTMLElement; take: () => void }> = [];

/** Gives the scrim to the oldest clear overlay still open, dropping the closed ones before it,
 *  unless a dialog that opened in the meantime already shows one. Says whether one took it. */
const handOver = (page: Document): boolean => {
  if (page.querySelector(shownScrims) != null) {
    return false;
  }
  const index = waiting.findIndex(({ element }) => element.isConnected && !isClosed(element));
  const next = waiting.splice(0, index < 0 ? waiting.length : index + 1)[index];
  next?.take();
  return next != null;
};

/**
 * Follows one overlay through every open and close of its life. Each time it opens it paints the
 * scrim only if no other scrim is shown, and when the one painting closes first, the oldest clear
 * overlay still open takes the scrim over, so a dialog left open never sits on an undimmed page.
 * Returns the teardown.
 */
const trackScrim = (element: HTMLElement, set: (scrim: Scrim) => void): (() => void) => {
  let owner = false;
  const entry = {
    element,
    take: () => {
      owner = true;
      element.setAttribute('data-scrim', 'shown');
      set('shown');
    },
  };
  const open = (): void => {
    const below = Array.from(element.ownerDocument.querySelectorAll(shownScrims)).some(
      (other) => other !== element,
    );
    if (!below) {
      entry.take();
      return;
    }
    owner = false;
    /** Set now, not on the next render, so a dialog opening in the same commit sees it. */
    element.setAttribute('data-scrim', 'nested');
    set('nested');
    if (!waiting.includes(entry)) {
      waiting.push(entry);
    }
  };
  const close = (): void => {
    const index = waiting.indexOf(entry);
    if (index >= 0) {
      waiting.splice(index, 1);
    }
    if (owner) {
      owner = false;
      /** The scrim now lives on the dialog left open; fading this one out as well would darken
       *  the page twice until its exit ends. */
      if (handOver(element.ownerDocument)) {
        set('nested');
      }
    }
  };

  let closed = isClosed(element);
  if (!closed) {
    open();
  }
  const observer = new MutationObserver(() => {
    if (isClosed(element) === closed) {
      return;
    }
    closed = !closed;
    if (closed) {
      close();
    } else {
      open();
    }
  });
  observer.observe(element, { attributes: true, attributeFilter: ['data-state', 'data-leave'] });
  return () => {
    observer.disconnect();
    close();
  };
};

/**
 * Keeps one dark layer on the page however many dialogs stack. An overlay that opens while
 * another scrim is shown stays clear, so a dialog over a dialog adds no darkening and the lower
 * one keeps its color. It still blocks the pointer the way it always has, and the darkness never
 * re-fades while the stack changes. The document is the scope rather than the React tree because
 * stacked dialogs are often siblings, and a nested provider is no sign that the parent is open.
 */
export function useScrim<T extends HTMLElement>(
  ref: React.ForwardedRef<T>,
): { ref: (node: T | null) => void; 'data-scrim': Scrim; nested: boolean } {
  /** A first guess from the page, so an overlay opening over a shown scrim is clear from its
   *  first paint; a theme's color transition would otherwise fade it out from dark. */
  const [scrim, setScrim] = React.useState<Scrim>(() =>
    typeof document !== 'undefined' && document.querySelector(shownScrims) != null
      ? 'nested'
      : 'pending',
  );
  const node = React.useRef<T | null>(null);
  const teardown = React.useRef<(() => void) | null>(null);

  const composed = React.useCallback(
    (element: T | null) => {
      /** Presence replaces the node when a dialog that stays mounted closes and reopens. */
      if (element != null && element !== node.current) {
        teardown.current?.();
        node.current = element;
        teardown.current = trackScrim(element, setScrim);
      }
      /** Strict Mode and a new `ref` detach a node that stays on the page, so only one that has
       *  really left is let go. One kept for its exit animation is marked closed first, which
       *  the observer answers. */
      if (element == null && node.current != null) {
        const left = node.current;
        queueMicrotask(() => {
          if (node.current !== left || left.isConnected) {
            return;
          }
          teardown.current?.();
          teardown.current = null;
          node.current = null;
        });
      }
      if (typeof ref === 'function') {
        ref(element);
      } else if (ref) {
        ref.current = element;
      }
    },
    [ref],
  );

  return { ref: composed, 'data-scrim': scrim, nested: scrim === 'nested' };
}

export const DialogOverlay: React.ForwardRefExoticComponent<
  Omit<DialogPrimitive.DialogOverlayProps & React.RefAttributes<HTMLDivElement>, 'ref'> &
    React.RefAttributes<HTMLDivElement>
> = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, style, ...props }, ref) => {
  const depth = React.useContext(DialogDepthContext);
  const overlayZIndex = 130 + (depth - 1) * 60;
  const { nested, ...scrim } = useScrim(ref);

  return (
    <DialogPrimitive.Overlay
      {...scrim}
      style={{ ...style, zIndex: overlayZIndex }}
      className={cn(
        'fixed inset-0',
        DIALOG_SCRIM_CLASS,
        'motion-safe:data-[state=closed]:fade-out-0 motion-safe:data-[state=open]:fade-in-0 motion-safe:data-[state=open]:animate-in motion-safe:data-[state=closed]:animate-out data-[state=closed]:pointer-events-none! motion-safe:ease-[cubic-bezier(0.23,1,0.32,1)] motion-safe:data-[state=closed]:duration-150 motion-safe:data-[state=open]:duration-200 motion-reduce:animate-none',
        className,
        nested && 'bg-transparent',
      )}
      {...props}
    />
  );
});
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

type DialogContentProps = React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean;
  disableScroll?: boolean;
  overlayClassName?: string;
  /**
   * Drop the default centering, surface and enter/exit classes so the caller owns the
   * dialog's geometry and animation (e.g. a shared-layout morph). Dialog semantics —
   * focus trap, Escape, scroll lock, aria wiring — are unchanged.
   */
  bare?: boolean;
  /** Keep the portal mounted while closed so the caller can animate the exit itself. */
  forceMount?: true;
  focusOutline?: FocusOutline;
};

/** Positioning and appearance a `bare` content opts out of. */
const DIALOG_SURFACE_CLASSES =
  /** `shadow-lg` is a black shadow, which carries no separation against
   *  a pure black surface, so high contrast trades it for a real edge. The
   *  theme's own edge is `dialogStroke`, none by default. The
   *  centering `translate-*` is the `translate` property, which the enter and
   *  exit keyframes' `transform` composes with instead of replacing, so the
   *  slide names only the 2% the surface travels. */
  'left-[50%] top-[50%] grid max-h-[90vh] w-full translate-x-[-50%] translate-y-[-50%] gap-4 overflow-y-auto rounded-2xl border-(length:--theme-dialog-stroke) border-border-light bg-surface-dialog py-6 px-theme-dialog-x shadow-lg data-[state=closed]:pointer-events-none! motion-safe:data-[state=closed]:fade-out-0 motion-safe:data-[state=open]:fade-in-0 motion-safe:data-[state=closed]:zoom-out-95 motion-safe:data-[state=open]:zoom-in-95 motion-safe:data-[state=closed]:slide-out-to-bottom-[2%] motion-safe:data-[state=open]:slide-in-from-bottom-[2%] motion-safe:ease-[cubic-bezier(0.23,1,0.32,1)] motion-safe:data-[state=open]:animate-in motion-safe:data-[state=open]:duration-200 motion-safe:data-[state=closed]:animate-out motion-safe:data-[state=closed]:duration-150 motion-reduce:animate-none high-contrast:border high-contrast:border-solid high-contrast:border-border-medium high-contrast:shadow-none';

const DialogContent: React.ForwardRefExoticComponent<
  Omit<DialogPrimitive.DialogContentProps & React.RefAttributes<HTMLDivElement>, 'ref'> & {
    showCloseButton?: boolean;
    disableScroll?: boolean;
    overlayClassName?: string;
    bare?: boolean;
    forceMount?: true;
    focusOutline?: FocusOutline;
  } & React.RefAttributes<HTMLDivElement>
> = React.forwardRef<React.ElementRef<typeof DialogPrimitive.Content>, DialogContentProps>(
  (
    {
      className,
      overlayClassName,
      showCloseButton = true,
      bare = false,
      forceMount,
      focusOutline,
      children,
      style,
      onEscapeKeyDown: propsOnEscapeKeyDown,
      ...props
    },
    ref,
  ) => {
    const depth = React.useContext(DialogDepthContext);
    const contentZIndex = 140 + (depth - 1) * 60;
    const overlayRef = React.useRef<HTMLDivElement | null>(null);
    /**
     * What `takeEscape` runs for this dialog when it is the one in front. Closing
     * goes through a hidden `Dialog.Close`, which drives Radix's own close path
     * and therefore works for controlled and uncontrolled dialogs alike.
     */
    const escapeFallbackRef = React.useRef<HTMLButtonElement>(null);
    const { contentRef, composedRef, handleEscapeKeyDown } = useDialogEscape({
      ref,
      onEscapeKeyDown: propsOnEscapeKeyDown,
      onClose: () => escapeFallbackRef.current?.click(),
    });
    useExitOnUnmount(overlayRef, contentRef);

    return (
      <DialogPortal forceMount={forceMount}>
        <DialogOverlay ref={overlayRef} className={overlayClassName} />
        <DialogPrimitive.Content
          ref={composedRef}
          style={{ ...style, zIndex: contentZIndex }}
          onEscapeKeyDown={handleEscapeKeyDown}
          className={cn(
            'text-text-primary fixed',
            !bare && DIALOG_SURFACE_CLASSES,
            focusOutlineVariants({ focusOutline }),
            className,
          )}
          {...props}
        >
          {children}
          <DialogPrimitive.Close
            ref={escapeFallbackRef}
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
          />
          {showCloseButton && (
            <DialogPrimitive.Close className="ring-ring-primary ring-offset-surface-dialog focus:ring-focus-control data-[state=open]:bg-surface-hover data-[state=open]:text-text-secondary min-h-theme-target min-w-theme-target absolute inset-e-4 top-4 inline-flex items-center justify-center rounded-sm opacity-70 transition-opacity hover:opacity-100 focus:ring-2 focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none motion-reduce:transition-none">
              <X className="size-theme-icon-lg" aria-hidden="true" />
              <span className="sr-only">Close</span>
            </DialogPrimitive.Close>
          )}
        </DialogPrimitive.Content>
      </DialogPortal>
    );
  },
);
DialogContent.displayName = DialogPrimitive.Content.displayName;

const DialogHeader: {
  ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>): JSX.Element;
  displayName: string;
} = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>): JSX.Element => (
  <div
    className={cn('space-y-theme-dialog-header flex flex-col text-start', className)}
    {...props}
  />
);
DialogHeader.displayName = 'DialogHeader';

const DialogFooter: {
  ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>): JSX.Element;
  displayName: string;
} = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>): JSX.Element => (
  <div className={cn('flex flex-wrap justify-end gap-2', className)} {...props} />
);
DialogFooter.displayName = 'DialogFooter';

const DialogTitle: React.ForwardRefExoticComponent<
  Omit<DialogPrimitive.DialogTitleProps & React.RefAttributes<HTMLHeadingElement>, 'ref'> & {
    focusOutline?: FocusOutline;
  } & React.RefAttributes<HTMLHeadingElement>
> = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title> & { focusOutline?: FocusOutline }
>(({ className, focusOutline, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn(
      'font-theme-dialog-title font-theme-dialog-title-weight text-dialog-title text-(length:--theme-dialog-title-size) leading-(--theme-dialog-title-leading) tracking-tight',
      focusOutlineVariants({ focusOutline }),
      className,
    )}
    {...props}
  />
));
DialogTitle.displayName = DialogPrimitive.Title.displayName;

const DialogDescription: React.ForwardRefExoticComponent<
  Omit<DialogPrimitive.DialogDescriptionProps & React.RefAttributes<HTMLParagraphElement>, 'ref'> &
    React.RefAttributes<HTMLParagraphElement>
> = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn('text-text-secondary text-sm', className)}
    {...props}
  />
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

/** `Dialog*` are the canonical names. The `OG*` names are the same components under the names the
 *  app has always imported, kept so existing call sites need no change. */
export {
  Dialog,
  DialogPortal,
  DialogClose,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
  Dialog as OGDialog,
  DialogPortal as OGDialogPortal,
  DialogOverlay as OGDialogOverlay,
  DialogClose as OGDialogClose,
  DialogTrigger as OGDialogTrigger,
  DialogContent as OGDialogContent,
  DialogHeader as OGDialogHeader,
  DialogFooter as OGDialogFooter,
  DialogTitle as OGDialogTitle,
  DialogDescription as OGDialogDescription,
};
