import * as React from 'react';

/** Longest an exit is allowed to hold its nodes, in case an animation never reports finished. */
const EXIT_LIMIT_MS = 400;

const release = (node: HTMLElement): void => {
  node.remove();
};

/**
 * Plays the exit of a dialog its parent stopped rendering while it was still open
 * (`{open && <Dialog open />}`). Radix animates the exit through its own presence, which a parent
 * that unmounts the whole dialog never gives it a chance to run, so the dialog used to vanish in
 * one frame. This puts the scrim and the surface back for the length of their `closed` animation,
 * inert and out of the accessibility tree, then drops them. A dialog that closes normally has
 * already left the DOM by the time it unmounts; one caught partway through its own exit is held
 * for what remains of it.
 *
 * Every dialog on the shared primitive gets the exit here rather than per call site: a call site
 * can keep its conditional render.
 */
export function useExitOnUnmount(...refs: Array<React.RefObject<HTMLElement | null>>): void {
  const held = React.useRef(refs);
  held.current = refs;
  React.useLayoutEffect(
    () => () => {
      const nodes = held.current.flatMap((ref) => (ref.current != null ? [ref.current] : []));
      const parents = nodes.map((node) => node.parentNode);
      /** Strict Mode runs this cleanup without removing the nodes, so the decision waits until
       *  React has finished the commit that either removed them or kept them. */
      queueMicrotask(() => {
        nodes.forEach((node, index) => {
          const parent = parents[index];
          if (node.isConnected || parent == null) {
            return;
          }
          node.setAttribute('data-state', 'closed');
          node.removeAttribute('id');
          node.removeAttribute('aria-labelledby');
          node.removeAttribute('aria-describedby');
          node.querySelectorAll('[id]').forEach((child) => child.removeAttribute('id'));
          node.setAttribute('inert', '');
          node.setAttribute('aria-hidden', 'true');
          node.style.pointerEvents = 'none';
          parent.appendChild(node);
          const animations = node.getAnimations?.() ?? [];
          if (animations.length === 0) {
            release(node);
            return;
          }
          const timer = window.setTimeout(() => release(node), EXIT_LIMIT_MS);
          void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
            window.clearTimeout(timer);
            release(node);
          });
        });
      });
    },
    [],
  );
}
