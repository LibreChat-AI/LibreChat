import { recipes } from './recipes';

const hostSelector =
  'button, a[href], [role="button"], [role^="menuitem"], [data-sidebar-icon-trigger]';
const scopeSelector = '[data-icon-motion-scope]';
const blockedSelector =
  '[disabled], [aria-disabled="true"], [aria-busy="true"], [hidden], [inert], [data-icon-motion="off"]';
interface Gesture {
  svg: SVGSVGElement;
  element: SVGElement;
  animation: Animation;
  identity: string;
  returnsToRest: boolean;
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
  hovered: boolean;
  focused: boolean;
  pressed: boolean;
}

/** Delegated events animate only explicitly scoped surfaces, including their marked portals. */
export function installIconMotion(doc: Document): () => void {
  const view = doc.defaultView;
  if (!view || !view.matchMedia || !view.Element.prototype.animate) {
    return () => {};
  }
  const reduced = view.matchMedia('(prefers-reduced-motion: reduce)');
  const controls = new Map<Element, Control>();
  const observer = new MutationObserver(() => {
    for (const control of controls.values()) {
      if (
        !control.host.isConnected ||
        !control.host.closest(scopeSelector) ||
        control.host.closest(blockedSelector) ||
        control.gestures.some(
          ({ svg, element, identity }) =>
            !svg.isConnected ||
            !element.isConnected ||
            svg.closest(blockedSelector) != null ||
            identity !== (svg.dataset.iconMotion ?? svg.getAttribute('class') ?? ''),
        )
      ) {
        dispose(control);
      }
    }
  });
  const dispose = (control: Control) => {
    control.gestures.forEach(({ animation }) => {
      animation.onfinish = null;
      animation.cancel();
    });
    controls.delete(control.host);
    if (controls.size === 0) observer.disconnect();
  };
  const reset = () => {
    for (const control of controls.values()) dispose(control);
  };
  const hostOf = (target: EventTarget | null): Element | null =>
    target instanceof view.Element ? target.closest(hostSelector) : null;
  const get = (host: Element): Control | undefined => {
    const existing = controls.get(host);
    if (existing) return existing;
    if (
      reduced.matches ||
      doc.hidden ||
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
          .find((name) => recipes[name]);
      if (!name || name.includes('chevron')) continue;
      const parts = recipes[name];
      if (!parts) continue;
      for (const part of parts) {
        for (const element of svg.querySelectorAll<SVGElement>(part.selector)) {
          const frames = part.frames.map((frame) => ({
            easing: 'cubic-bezier(0.4, 0, 0.2, 1)',
            ...frame,
            ...(part.origin ? { transformOrigin: part.origin, transformBox: 'view-box' } : {}),
          }));
          const animation = element.animate(frames, {
            duration: part.duration ?? Math.min(720, Math.max(420, (frames.length - 1) * 240)),
            // Ease each movement independently so later steps are not compressed into a fast start.
            easing: 'linear',
            fill: 'both',
          });
          animation.pause();
          animation.currentTime = 0;
          gestures.push({
            svg,
            element,
            identity: svg.dataset.iconMotion ?? svg.getAttribute('class') ?? '',
            animation,
            returnsToRest:
              part.endsAtRest === true ||
              poseOf(part.frames[0]) === poseOf(part.frames[part.frames.length - 1]),
          });
        }
      }
    }
    if (!gestures.length) return;
    const control: Control = { host, gestures, hovered: false, focused: false, pressed: false };
    controls.set(host, control);
    observer.observe(doc.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'disabled',
        'aria-disabled',
        'aria-busy',
        'hidden',
        'inert',
        'data-icon-motion',
        'data-icon-motion-scope',
      ],
    });
    return control;
  };
  const update = (control: Control) => {
    if (
      reduced.matches ||
      !control.host.closest(scopeSelector) ||
      control.host.closest(blockedSelector)
    ) {
      dispose(control);
      return;
    }
    const active = control.hovered || control.focused || control.pressed;
    for (const { animation, returnsToRest } of control.gestures) {
      animation.onfinish = null;
      if (active) {
        // Reuse the current playhead when reversing, including rapid re-entry.
        animation.updatePlaybackRate(1);
        if (animation.playState !== 'finished') animation.play();
      } else {
        if (
          Number(animation.currentTime) <= 0 ||
          (returnsToRest && animation.playState === 'finished' && animation.playbackRate > 0)
        ) {
          animation.cancel();
        } else if (animation.playState !== 'idle') {
          animation.updatePlaybackRate(-1);
          animation.onfinish = () => {
            if (control.hovered || control.focused || control.pressed) return;
            animation.cancel();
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
    if (!host || (event.pointerType === 'touch' && event.type === 'pointerover')) return;
    if (
      (event.type === 'pointerover' || event.type === 'pointerout') &&
      event.relatedTarget instanceof view.Node &&
      host.contains(event.relatedTarget)
    )
      return;
    const entering = event.type === 'pointerover' || event.type === 'pointerdown';
    const control = entering ? get(host) : controls.get(host);
    if (!control) return;
    if (event.type === 'pointerover') control.hovered = true;
    if (event.type === 'pointerout') {
      control.hovered = false;
      control.pressed = false;
    }
    if (event.type === 'pointerdown' && event.button === 0) control.pressed = true;
    if (event.type === 'pointerup' || event.type === 'pointercancel') control.pressed = false;
    update(control);
  };
  const focus = (event: FocusEvent) => {
    const host = hostOf(event.target);
    if (!host || (event.relatedTarget instanceof view.Node && host.contains(event.relatedTarget)))
      return;
    const visible =
      event.type === 'focusin' &&
      (host.matches(':focus-visible') || host.querySelector(':focus-visible') != null);
    const control = visible ? get(host) : controls.get(host);
    if (!control) return;
    control.focused = visible;
    if (!visible) control.pressed = false;
    update(control);
  };
  const key = (event: KeyboardEvent) => {
    if (!['Enter', ' '].includes(event.key) || event.repeat) return;
    const host = hostOf(event.target);
    const control = host && controls.get(host);
    if (!control) return;
    control.pressed = event.type === 'keydown';
    update(control);
  };
  const visibility = () => {
    if (doc.hidden) reset();
  };
  const preference = () => {
    if (reduced.matches) reset();
  };
  const pointerEvents = [
    'pointerover',
    'pointerout',
    'pointerdown',
    'pointerup',
    'pointercancel',
  ] as const;
  pointerEvents.forEach((name) => doc.addEventListener(name, pointer, { passive: true }));
  doc.addEventListener('focusin', focus);
  doc.addEventListener('focusout', focus);
  doc.addEventListener('keydown', key);
  doc.addEventListener('keyup', key);
  doc.addEventListener('visibilitychange', visibility);
  view.addEventListener('blur', reset);
  reduced.addEventListener('change', preference);
  return () => {
    reset();
    pointerEvents.forEach((name) => doc.removeEventListener(name, pointer));
    doc.removeEventListener('focusin', focus);
    doc.removeEventListener('focusout', focus);
    doc.removeEventListener('keydown', key);
    doc.removeEventListener('keyup', key);
    doc.removeEventListener('visibilitychange', visibility);
    view.removeEventListener('blur', reset);
    reduced.removeEventListener('change', preference);
  };
}
