import { recipes } from './recipes';

const hostSelector =
  'button, a[href], [role="button"], [role^="menuitem"], [data-sidebar-icon-trigger]';
const scopeSelector = '[data-icon-motion-scope]';
const blockedSelector =
  '[disabled], [aria-disabled="true"], [aria-busy="true"], [hidden], [inert], [data-icon-motion="off"]';
const ancestorAttributes = [
  'disabled',
  'aria-disabled',
  'aria-busy',
  'hidden',
  'inert',
  'data-icon-motion',
  'data-icon-motion-scope',
];
const hostAttributes = [...ancestorAttributes, 'class'];

interface Gesture {
  svg: SVGSVGElement;
  element: SVGElement;
  animation: Animation;
  identity: string;
  returnsToRest: boolean;
  origin?: string;
  originApplied: boolean;
  prevOrigin: string;
  prevBox: string;
}
const poseOf = (frame: Keyframe): string =>
  JSON.stringify(
    Object.entries(frame)
      .filter(([key]) => !['offset', 'easing', 'composite'].includes(key))
      .sort(([a], [b]) => a.localeCompare(b)),
  );

interface Control {
  host: Element;
  gestures: Gesture[];
  observer: MutationObserver | null;
  hovered: boolean;
  pressed: boolean;
}

const subscribeMedia = (query: MediaQueryList, listener: () => void): (() => void) => {
  if (typeof query.addEventListener === 'function') {
    query.addEventListener('change', listener);
    return () => query.removeEventListener('change', listener);
  }
  if (typeof query.addListener === 'function') {
    query.addListener(listener);
    return () => query.removeListener(listener);
  }
  return () => {};
};

const setPlaybackRate = (animation: Animation, rate: number): void => {
  if (typeof animation.updatePlaybackRate === 'function') {
    animation.updatePlaybackRate(rate);
  } else {
    animation.playbackRate = rate;
  }
};

/** Delegated fine-pointer hover animates only explicitly scoped surfaces, including marked portals. */
export function installIconMotion(doc: Document): () => void {
  const view = doc.defaultView;
  if (!view || !view.matchMedia || typeof view.Element?.prototype?.animate !== 'function') {
    return () => {};
  }
  const reduced = view.matchMedia('(prefers-reduced-motion: reduce)');
  const fineHover = view.matchMedia('(hover: hover) and (pointer: fine)');
  const controls = new Map<Element, Control>();
  let settled = new WeakSet<Element>();
  const applyOrigin = (gesture: Gesture) => {
    if (!gesture.origin || gesture.originApplied) return;
    gesture.prevOrigin = gesture.element.style.transformOrigin;
    gesture.prevBox = gesture.element.style.transformBox;
    // Apply static origin/box outside keyframes so the engine does not animate them per frame.
    gesture.element.style.transformOrigin = gesture.origin;
    gesture.element.style.transformBox = 'view-box';
    gesture.originApplied = true;
  };
  const restoreOrigin = (gesture: Gesture) => {
    if (!gesture.originApplied) return;
    gesture.element.style.transformOrigin = gesture.prevOrigin;
    gesture.element.style.transformBox = gesture.prevBox;
    gesture.originApplied = false;
  };
  const cancelGesture = (gesture: Gesture) => {
    gesture.animation.onfinish = null;
    gesture.animation.cancel();
    restoreOrigin(gesture);
  };
  const dispose = (control: Control) => {
    control.observer?.disconnect();
    control.observer = null;
    for (let i = control.gestures.length - 1; i >= 0; i--) {
      cancelGesture(control.gestures[i]);
    }
    controls.delete(control.host);
  };
  const isValid = (control: Control): boolean =>
    control.host.isConnected &&
    control.host.closest(scopeSelector) != null &&
    control.host.closest(blockedSelector) == null &&
    !control.gestures.some(
      ({ svg, element, identity }) =>
        !svg.isConnected ||
        !element.isConnected ||
        svg.closest(blockedSelector) != null ||
        svg.classList.contains('animate-spin') ||
        identity !== (svg.dataset.iconMotion ?? svg.getAttribute('class') ?? ''),
    );
  const observeControl = (control: Control): MutationObserver | null => {
    const Observer = view.MutationObserver;
    if (typeof Observer !== 'function') return null;
    const { host } = control;
    const ancestors: Node[] = [];
    for (let parent = host.parentNode; parent && parent !== doc; parent = parent.parentNode) {
      ancestors.push(parent);
    }
    const ancestorsChanged = (): boolean => {
      let index = 0;
      for (let parent = host.parentNode; parent && parent !== doc; parent = parent.parentNode) {
        if (ancestors[index++] !== parent) return true;
      }
      return index !== ancestors.length;
    };
    const observer = new Observer((records) => {
      let relevant = false;
      let ancestorRemoval = false;
      for (const record of records) {
        if (
          record.type === 'attributes' ||
          record.target === host ||
          host.contains(record.target)
        ) {
          relevant = true;
        } else if (record.removedNodes.length > 0) {
          relevant = true;
          ancestorRemoval = true;
        }
      }
      if (!relevant) return;
      if (!isValid(control)) {
        dispose(control);
        return;
      }
      if (ancestorRemoval && ancestorsChanged()) {
        control.observer?.disconnect();
        control.observer = observeControl(control);
      }
    });
    observer.observe(host, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: hostAttributes,
    });
    // Observe only direct child removals and scoped/blocked attributes along the ancestor chain,
    // never subtree:true above the host so sibling DOM updates (such as chat streaming) never wake it.
    for (const parent of ancestors) {
      if (parent instanceof view.Element) {
        observer.observe(parent, {
          childList: true,
          attributes: true,
          attributeFilter: ancestorAttributes,
        });
      } else {
        observer.observe(parent, { childList: true });
      }
    }
    return observer;
  };
  const reset = () => {
    for (const control of controls.values()) dispose(control);
    settled = new WeakSet<Element>();
  };
  const hostOf = (target: EventTarget | null): Element | null =>
    target instanceof view.Element ? target.closest(hostSelector) : null;
  const get = (host: Element): Control | undefined => {
    const existing = controls.get(host);
    if (existing) return existing;
    if (
      reduced.matches ||
      !fineHover.matches ||
      doc.hidden ||
      !host.isConnected ||
      !host.closest(scopeSelector) ||
      host.closest(blockedSelector)
    )
      return;
    const gestures: Gesture[] = [];
    for (const svg of host.querySelectorAll<SVGSVGElement>('svg')) {
      if (
        svg.closest(hostSelector) !== host ||
        svg.closest(blockedSelector) ||
        svg.classList.contains('animate-spin')
      )
        continue;
      const name =
        svg.dataset.iconMotion ??
        [...svg.classList]
          .filter((c) => c.startsWith('lucide-'))
          .map((c) => c.slice(7))
          .find((candidate) => recipes[candidate]);
      if (!name || name.includes('chevron')) continue;
      const parts = recipes[name];
      if (!parts) continue;
      for (const part of parts) {
        for (const element of svg.querySelectorAll<SVGElement>(part.selector)) {
          if (typeof element.animate !== 'function') continue;
          const frames = part.frames.map((frame) => ({
            easing: 'cubic-bezier(0.4, 0, 0.2, 1)',
            ...frame,
          }));
          let animation: Animation;
          try {
            animation = element.animate(frames, {
              duration: part.duration ?? Math.min(720, Math.max(420, (frames.length - 1) * 240)),
              // Ease each movement independently so later steps are not compressed into a fast start.
              easing: 'linear',
              fill: 'both',
            });
          } catch {
            continue;
          }
          animation.pause();
          animation.currentTime = 0;
          const gesture: Gesture = {
            svg,
            element,
            identity: svg.dataset.iconMotion ?? svg.getAttribute('class') ?? '',
            animation,
            returnsToRest:
              part.endsAtRest === true ||
              poseOf(part.frames[0]) === poseOf(part.frames[part.frames.length - 1]),
            origin: part.origin,
            originApplied: false,
            prevOrigin: '',
            prevBox: '',
          };
          applyOrigin(gesture);
          gestures.push(gesture);
        }
      }
    }
    if (!gestures.length) return;
    const control: Control = { host, gestures, observer: null, hovered: false, pressed: false };
    control.observer = observeControl(control);
    controls.set(host, control);
    return control;
  };
  const update = (control: Control) => {
    if (reduced.matches || !fineHover.matches || !isValid(control)) {
      dispose(control);
      return;
    }
    const active = control.hovered || control.pressed;
    const allReturnToRest = control.gestures.every((g) => g.returnsToRest);
    for (const gesture of control.gestures) {
      const { animation, returnsToRest } = gesture;
      animation.onfinish = null;
      if (active) {
        applyOrigin(gesture);
        // Reuse the current playhead when reversing, including rapid re-entry.
        setPlaybackRate(animation, 1);
        if (allReturnToRest) {
          animation.onfinish = () => {
            if (animation.playbackRate <= 0) return;
            if (
              control.gestures.every(
                (g) => g.animation.playState === 'finished' && g.animation.playbackRate > 0,
              )
            ) {
              settled.add(control.host);
              dispose(control);
            }
          };
        }
        if (animation.playState !== 'finished') animation.play();
      } else {
        if (
          Number(animation.currentTime) <= 0 ||
          (returnsToRest && animation.playState === 'finished' && animation.playbackRate > 0)
        ) {
          cancelGesture(gesture);
        } else if (animation.playState !== 'idle') {
          setPlaybackRate(animation, -1);
          animation.onfinish = () => {
            if (control.hovered || control.pressed) return;
            cancelGesture(gesture);
            if (control.gestures.every((g) => g.animation.playState === 'idle')) dispose(control);
          };
          animation.play();
        }
      }
    }
    if (!active && control.gestures.every((g) => g.animation.playState === 'idle'))
      dispose(control);
  };
  const pointer = (event: PointerEvent) => {
    const host = hostOf(event.target);
    if (!host) return;
    if (
      (event.type === 'pointerover' || event.type === 'pointerout') &&
      event.relatedTarget instanceof view.Node &&
      host.contains(event.relatedTarget)
    )
      return;
    if (event.type === 'pointerout') {
      settled.delete(host);
    }
    if (event.pointerType === 'touch') {
      const existing = controls.get(host);
      if (!existing) return;
      if (event.type === 'pointerout') {
        existing.hovered = false;
        existing.pressed = false;
        update(existing);
      } else if (event.type === 'pointercancel') {
        existing.pressed = false;
        update(existing);
      }
      return;
    }
    if (event.type === 'pointerover') {
      if (!fineHover.matches || settled.has(host)) return;
      const control = get(host);
      if (!control) return;
      control.hovered = true;
      update(control);
      return;
    }
    const control = controls.get(host);
    if (!control) return;
    if (event.type === 'pointerout') {
      control.hovered = false;
      control.pressed = false;
    } else if (event.type === 'pointerdown' && event.button === 0) {
      control.pressed = true;
    } else if (event.type === 'pointerup' || event.type === 'pointercancel') {
      control.pressed = false;
    }
    update(control);
  };
  const visibility = () => {
    if (doc.hidden) reset();
  };
  const preference = () => {
    if (reduced.matches || !fineHover.matches) reset();
  };
  const pointerEvents = [
    'pointerover',
    'pointerout',
    'pointerdown',
    'pointerup',
    'pointercancel',
  ] as const;
  pointerEvents.forEach((name) => doc.addEventListener(name, pointer, { passive: true }));
  doc.addEventListener('visibilitychange', visibility);
  view.addEventListener('blur', reset);
  const stopReduced = subscribeMedia(reduced, preference);
  const stopFineHover = subscribeMedia(fineHover, preference);
  return () => {
    reset();
    pointerEvents.forEach((name) => doc.removeEventListener(name, pointer));
    doc.removeEventListener('visibilitychange', visibility);
    view.removeEventListener('blur', reset);
    stopReduced();
    stopFineHover();
  };
}
