import type { Part } from './recipes';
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
  part: Part;
  /** A held part has none until the pointer first moves it. */
  animation: Animation | null;
  /** Whether a held part is at, or on its way to, its pose. */
  posed: boolean;
  identity: string;
  originApplied: boolean;
  prevOrigin: string;
  prevBox: string;
}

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
    const { origin } = gesture.part;
    if (!origin || gesture.originApplied) return;
    gesture.prevOrigin = gesture.element.style.transformOrigin;
    gesture.prevBox = gesture.element.style.transformBox;
    // Apply static origin/box outside keyframes so the engine does not animate them per frame.
    gesture.element.style.transformOrigin = origin;
    gesture.element.style.transformBox = 'view-box';
    gesture.originApplied = true;
  };
  const restoreOrigin = (gesture: Gesture) => {
    if (!gesture.originApplied) return;
    gesture.element.style.transformOrigin = gesture.prevOrigin;
    gesture.element.style.transformBox = gesture.prevBox;
    if (!gesture.element.getAttribute('style')) gesture.element.removeAttribute('style');
    gesture.originApplied = false;
  };
  const cancelAnimation = (gesture: Gesture) => {
    if (!gesture.animation) return;
    gesture.animation.onfinish = null;
    gesture.animation.cancel();
  };
  const cancelGesture = (gesture: Gesture) => {
    cancelAnimation(gesture);
    restoreOrigin(gesture);
  };
  /** Springs from wherever the part is now to its pose or back to rest, always forwards, so the
   *  way back starts at once rather than replaying the way out in reverse. */
  const spring = (gesture: Gesture, posed: boolean) => {
    const { element, part } = gesture;
    const rest = part.frames[0];
    const target = part.frames[posed ? part.frames.length - 1 : 0];
    const style = view.getComputedStyle(element) as unknown as Record<string, string>;
    const from = Object.fromEntries(
      Object.keys(target)
        .filter((key) => key !== 'easing' && key !== 'offset')
        .map((key) => [key, style[key] || rest[key]]),
    );
    let animation: Animation;
    try {
      animation = element.animate([{ ...from, easing: rest.easing }, target], {
        duration: part.duration,
        fill: 'both',
      });
    } catch {
      return;
    }
    cancelAnimation(gesture);
    gesture.animation = animation;
    gesture.posed = posed;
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
          let animation: Animation | null = null;
          if (!part.held) {
            const frames = part.frames.map((frame) => ({
              easing: 'cubic-bezier(0.4, 0, 0.2, 1)',
              ...frame,
            }));
            try {
              animation = element.animate(frames, {
                duration: part.duration,
                delay: part.delay,
                // Ease each movement independently so later steps are not compressed into a fast start.
                easing: 'linear',
                fill: 'both',
              });
            } catch {
              continue;
            }
            animation.pause();
            animation.currentTime = 0;
          }
          const gesture: Gesture = {
            svg,
            element,
            part,
            animation,
            posed: false,
            identity: svg.dataset.iconMotion ?? svg.getAttribute('class') ?? '',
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
  const isActive = (control: Control): boolean => control.hovered || control.pressed;
  /** Nothing left to move, hold or reverse. */
  const isDone = ({ part, animation }: Gesture, active: boolean): boolean => {
    if (!animation || animation.playState === 'idle') return true;
    if (animation.playState !== 'finished') return false;
    if (part.held) return !active;
    return part.once === true || animation.playbackRate > 0;
  };
  const settle = (control: Control) => {
    const active = isActive(control);
    if (!control.gestures.every((gesture) => isDone(gesture, active))) return;
    // A gesture that finished under the pointer does not restart until the pointer comes back.
    if (active) settled.add(control.host);
    dispose(control);
  };
  const finish = (control: Control, gesture: Gesture) => {
    const { animation, part } = gesture;
    if (!part.held && !isActive(control) && animation && animation.playbackRate < 0) {
      cancelGesture(gesture);
    }
    settle(control);
  };
  const update = (control: Control) => {
    if (reduced.matches || !fineHover.matches || !isValid(control)) {
      dispose(control);
      return;
    }
    const active = isActive(control);
    for (const gesture of control.gestures) {
      const { part } = gesture;
      if (part.held) {
        if (gesture.posed !== active) spring(gesture, active);
      } else if (gesture.animation) {
        const { animation } = gesture;
        if (part.once) {
          if (active && animation.playState === 'paused') animation.play();
        } else if (active) {
          applyOrigin(gesture);
          // Reuse the current playhead when reversing, including rapid re-entry.
          setPlaybackRate(animation, 1);
          if (animation.playState !== 'finished') animation.play();
        } else if (
          Number(animation.currentTime) <= 0 ||
          (animation.playState === 'finished' && animation.playbackRate > 0)
        ) {
          cancelGesture(gesture);
        } else if (animation.playState !== 'idle') {
          setPlaybackRate(animation, -1);
          animation.play();
        }
      }
      if (gesture.animation) gesture.animation.onfinish = () => finish(control, gesture);
    }
    settle(control);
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
