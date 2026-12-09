import { createElement } from 'react';
import { Bot, SquarePen } from 'lucide-react';
import { render } from '@testing-library/react';
import { installIconMotion } from './controller';
import { ActionIcon } from './ActionIcon';

function animationMock() {
  return {
    playState: 'running',
    currentTime: 0,
    playbackRate: 1,
    onfinish: null as null | (() => void),
    pause: jest.fn(function (this: { playState: string }) {
      this.playState = 'paused';
    }),
    play: jest.fn(function (this: { playState: string }) {
      this.playState = 'running';
    }),
    cancel: jest.fn(function (this: { playState: string }) {
      this.playState = 'idle';
    }),
    updatePlaybackRate: jest.fn(function (this: { playbackRate: number }, rate: number) {
      this.playbackRate = rate;
    }),
  };
}

interface MediaMock {
  matches: boolean;
  addEventListener: jest.Mock;
  removeEventListener: jest.Mock;
}

let animations: ReturnType<typeof animationMock>[];
let animateCalls: Array<{ target: Element; frames: Keyframe[]; options: KeyframeAnimationOptions }>;
let reducedMedia: MediaMock;
let fineHoverMedia: MediaMock;
let cleanup: () => void;
const originalAnimate = Element.prototype.animate;
const originalMatchMedia = window.matchMedia;
const fire = (target: Element, type: string, extra = {}) => {
  const event = new Event(type, { bubbles: true });
  Object.assign(event, { pointerType: 'mouse', button: 0, relatedTarget: null, ...extra });
  target.dispatchEvent(event);
};
function control(icon = 'search', scoped = true) {
  const button = document.createElement('button');
  if (scoped) button.setAttribute('data-icon-motion-scope', 'sidebar');
  button.innerHTML = `<svg class="lucide lucide-${icon}"><path d="M21 21l-4-4"/><circle cx="11" cy="11" r="8"/></svg>`;
  document.body.append(button);
  return button;
}
beforeEach(() => {
  animations = [];
  animateCalls = [];
  reducedMedia = { matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() };
  fineHoverMedia = { matches: true, addEventListener: jest.fn(), removeEventListener: jest.fn() };
  window.matchMedia = jest.fn((query: string) =>
    query.includes('prefers-reduced-motion') ? reducedMedia : fineHoverMedia,
  ) as unknown as typeof window.matchMedia;
  Element.prototype.animate = jest.fn(function (
    this: Element,
    frames: Keyframe[],
    options: KeyframeAnimationOptions,
  ) {
    const animation = animationMock();
    animations.push(animation);
    animateCalls.push({ target: this, frames, options });
    return animation;
  }) as unknown as typeof Element.prototype.animate;
  cleanup = installIconMotion(document);
});
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  Element.prototype.animate = originalAnimate;
  window.matchMedia = originalMatchMedia;
});

it('does no animation work until an applicable control is engaged', () => {
  const button = control();
  expect(animations).toHaveLength(0);
  fire(button, 'pointerover');
  expect(animations).toHaveLength(2);
  expect(animations.every((a) => a.playState === 'running')).toBe(true);
});

it('keeps unscoped icons static on hover, focus and press, including explicit recipes', () => {
  const button = control('search', false);
  fire(button, 'pointerover');
  button.focus();
  fire(button, 'pointerdown');
  button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  button.querySelector('svg')!.setAttribute('data-icon-motion', 'custom-regenerate');
  fire(button, 'pointerover');
  expect(animations).toHaveLength(0);
});

it.each(['sidebar', 'account-menu', 'temporary-chat'])(
  'animates controls inside the %s scope',
  (scope) => {
    const root = document.createElement('div');
    root.setAttribute('data-icon-motion-scope', scope);
    document.body.append(root);
    const button = control('search', false);
    root.append(button);
    fire(button, 'pointerover');
    expect(animations).toHaveLength(2);
  },
);

it('requires a portal to opt in separately from its trigger', () => {
  const trigger = control();
  const portal = document.createElement('div');
  document.body.append(portal);
  const item = control('search', false);
  item.setAttribute('role', 'menuitem');
  portal.append(item);
  fire(item, 'pointerover');
  expect(trigger.hasAttribute('data-icon-motion-scope')).toBe(true);
  expect(animations).toHaveLength(0);
  portal.setAttribute('data-icon-motion-scope', 'account-menu');
  fire(item, 'pointerover');
  expect(animations).toHaveLength(2);
});

it('preserves opt-outs inside an allowed scope', () => {
  const root = document.createElement('div');
  root.setAttribute('data-icon-motion', 'off');
  document.body.append(root);
  const button = control();
  root.append(button);
  fire(button, 'pointerover');
  button.focus();
  expect(animations).toHaveLength(0);
});

it.each(['remove scope', 'move outside'])('cancels active motion on %s', async (change) => {
  const root = document.createElement('div');
  root.setAttribute('data-icon-motion-scope', 'sidebar');
  document.body.append(root);
  const button = control('search', false);
  root.append(button);
  fire(button, 'pointerover');
  expect(animations).toHaveLength(2);
  if (change === 'remove scope') root.removeAttribute('data-icon-motion-scope');
  else document.body.append(button);
  await Promise.resolve();
  expect(animations.every((a) => a.playState === 'idle')).toBe(true);
  fire(button, 'pointerover');
  expect(animations).toHaveLength(2);
});

it('refreshes ancestor observations when an active control moves between scoped containers', async () => {
  const scopeA = document.createElement('div');
  scopeA.setAttribute('data-icon-motion-scope', 'sidebar');
  const scopeB = document.createElement('div');
  scopeB.setAttribute('data-icon-motion-scope', 'account-menu');
  const wrapperB = document.createElement('div');
  scopeB.append(wrapperB);
  document.body.append(scopeA, scopeB);

  const button = control('search', false);
  scopeA.append(button);
  fire(button, 'pointerover');
  expect(animations).toHaveLength(2);
  expect(animations.every((a) => a.playState === 'running')).toBe(true);

  // Move button to another connected motion-scoped container; motion stays active and observes scopeB.
  wrapperB.append(button);
  await Promise.resolve();
  expect(animations.every((a) => a.playState === 'running')).toBe(true);

  // Blocking the new container now cancels active motion and restores inline styles.
  scopeB.setAttribute('data-icon-motion', 'off');
  await Promise.resolve();
  expect(animations.every((a) => a.playState === 'idle')).toBe(true);
});

it('reverses the current playhead and reuses it on rapid re-entry', () => {
  const button = control();
  fire(button, 'pointerover');
  animations.forEach((a) => {
    a.currentTime = 90;
  });
  fire(button, 'pointerout');
  expect(animations.every((a) => a.playbackRate < 0 && a.currentTime === 90)).toBe(true);
  fire(button, 'pointerover');
  expect(animations).toHaveLength(2);
  expect(animations.every((a) => a.playbackRate === 1 && a.currentTime === 90)).toBe(true);
});

it('does not restart when moving between descendants of the same control', () => {
  const button = control();
  fire(button, 'pointerover');
  fire(button.querySelector('path')!, 'pointerover', { relatedTarget: button });
  expect(animations.every((a) => a.play.mock.calls.length === 1)).toBe(true);
});

it('keeps keyboard focus and keyboard activation static apart from fine-pointer hover', () => {
  const button = control();
  button.focus();
  button.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  button.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
  button.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
  button.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
  expect(animations).toHaveLength(0);

  // Fine-pointer hover animates and mouse press preserves playback speed while active.
  fire(button, 'pointerover');
  animations.forEach((a) => {
    a.currentTime = 90;
  });
  fire(button, 'pointerdown', { button: 0 });
  expect(animations.every((a) => a.playbackRate === 1)).toBe(true);
  fire(button, 'pointerup', { button: 0 });
  expect(animations.every((a) => a.playbackRate === 1)).toBe(true);
  fire(button, 'pointerout');
  expect(animations.every((a) => a.playbackRate < 0)).toBe(true);
});

it('excludes chevrons, disabled controls, decorative icons, touch hover, touch press and coarse pointers', () => {
  fire(control('chevron-down'), 'pointerover');
  const disabled = control();
  disabled.disabled = true;
  fire(disabled, 'pointerover');
  const touch = control();
  fire(touch, 'pointerover', { pointerType: 'touch' });
  fire(touch, 'pointerdown', { pointerType: 'touch', button: 0 });
  const barePress = control();
  fire(barePress, 'pointerdown', { pointerType: 'mouse', button: 0 });
  const decoration = document.createElement('div');
  decoration.innerHTML = control().innerHTML;
  document.body.append(decoration);
  fire(decoration, 'pointerover');
  expect(animations).toHaveLength(0);

  // Coarse / non-hover devices never animate even on synthetic mouse pointerover.
  fineHoverMedia.matches = false;
  fire(control(), 'pointerover', { pointerType: 'mouse' });
  expect(animations).toHaveLength(0);
});

it('cancels active motion when pointer capability switches away from fine hover', () => {
  const button = control();
  fire(button, 'pointerover');
  expect(animations).toHaveLength(2);
  fineHoverMedia.matches = false;
  fineHoverMedia.addEventListener.mock.calls[0][1]();
  expect(animations.every((a) => a.cancel.mock.calls.length === 1)).toBe(true);
});

it('cancels existing motion when reduced motion is enabled and prevents future motion', () => {
  fire(control(), 'pointerover');
  reducedMedia.matches = true;
  reducedMedia.addEventListener.mock.calls[0][1]();
  expect(animations.every((a) => a.cancel.mock.calls.length === 1)).toBe(true);
  fire(control(), 'pointerover');
  expect(animations).toHaveLength(2);
});

it('cancels when a control is removed or disabled', async () => {
  const button = control();
  fire(button, 'pointerover');
  button.disabled = true;
  await Promise.resolve();
  expect(animations.every((a) => a.playState === 'idle')).toBe(true);
  const other = control();
  fire(other, 'pointerover');
  other.remove();
  await Promise.resolve();
  expect(animations.every((a) => a.playState === 'idle')).toBe(true);
});

it('cancels the old hover when an icon changes state or starts spinning', async () => {
  const button = control();
  fire(button, 'pointerover');
  button.querySelector('svg')!.setAttribute('data-icon-motion', 'off');
  await Promise.resolve();
  expect(animations.every((a) => a.playState === 'idle')).toBe(true);

  const spinnerButton = control();
  fire(spinnerButton, 'pointerover');
  expect(animations).toHaveLength(4);
  spinnerButton.querySelector('svg')!.classList.add('animate-spin');
  await Promise.resolve();
  expect(animations.slice(2).every((a) => a.playState === 'idle')).toBe(true);
});

it('scopes MutationObserver away from documentElement subtree and ignores sibling streaming writes', async () => {
  const observeSpy = jest.spyOn(MutationObserver.prototype, 'observe');
  const disconnectSpy = jest.spyOn(MutationObserver.prototype, 'disconnect');
  try {
    const aside = document.createElement('aside');
    aside.setAttribute('data-icon-motion-scope', 'sidebar');
    const button = control('search', false);
    aside.append(button);
    const main = document.createElement('main');
    const stream = document.createElement('div');
    main.append(stream);
    document.body.append(aside, main);

    fire(button, 'pointerover');
    expect(observeSpy).toHaveBeenCalled();
    for (const [target, options] of observeSpy.mock.calls) {
      if (target !== button) {
        expect(options?.subtree).not.toBe(true);
      }
    }

    // Sibling streaming DOM mutations inside <main> do not cancel or disturb the hovered button.
    for (let i = 0; i < 20; i++) {
      const span = document.createElement('span');
      span.textContent = `token-${i}`;
      stream.append(span);
    }
    await Promise.resolve();
    expect(animations.every((a) => a.playState === 'running')).toBe(true);

    // Completing a returnsToRest gesture disconnects its observer and cleans up animations while still hovered.
    animations.forEach((a) => {
      a.currentTime = 720;
      a.playState = 'finished';
    });
    animations[0].onfinish?.();
    expect(animations.every((a) => a.playState === 'idle')).toBe(true);
    expect(disconnectSpy).toHaveBeenCalled();

    // Staying hovered / pressing does not restart until pointerout + fresh pointerover.
    fire(button, 'pointerdown', { button: 0 });
    expect(animations).toHaveLength(2);
    fire(button, 'pointerout');
    fire(button, 'pointerover');
    expect(animations).toHaveLength(4);
  } finally {
    observeSpy.mockRestore();
    disconnectSpy.mockRestore();
  }
});

it('applies transformOrigin and transformBox statically outside keyframes and restores prior styles', () => {
  const { container } = render(
    createElement(
      'button',
      { 'data-icon-motion-scope': 'sidebar' },
      createElement(ActionIcon, { icon: SquarePen }),
    ),
  );
  const button = container.querySelector('button')!;
  const ink = button.querySelector<SVGPathElement>('[data-part="ink"]')!;
  expect(ink.getAttribute('opacity')).toBe('0');
  ink.style.transformOrigin = '1px 2px';

  fire(button, 'pointerover');
  expect(animateCalls).toHaveLength(2);
  for (const call of animateCalls) {
    for (const frame of call.frames) {
      expect(frame).not.toHaveProperty('transformOrigin');
      expect(frame).not.toHaveProperty('transformBox');
      expect(frame).not.toHaveProperty('strokeDashoffset');
    }
  }
  expect(ink.style.transformOrigin).toBe('8px 17px');
  expect(ink.style.transformBox).toBe('view-box');

  fire(button, 'pointerout');
  expect(ink.style.transformOrigin).toBe('1px 2px');
  expect(ink.style.transformBox).toBe('');
});

it('re-applies static transformOrigin when a finished sibling gesture restarts on rapid re-entry', () => {
  const { container } = render(
    createElement('button', { 'data-icon-motion-scope': 'sidebar' }, createElement(Bot)),
  );
  const button = container.querySelector('button')!;
  const antenna = button.querySelector<SVGPathElement>('svg > :nth-child(1)')!;

  fire(button, 'pointerover');
  expect(animations).toHaveLength(3);
  expect(antenna.style.transformOrigin).toBe('12px 8px');

  // Antenna finishes earlier than eyes, then user leaves and rapidly re-enters while eyes reverse.
  animations[0].currentTime = 500;
  animations[1].currentTime = 500;
  animations[2].currentTime = 480;
  animations[2].playState = 'finished';
  fire(button, 'pointerout');
  expect(animations[2].playState).toBe('idle');
  expect(antenna.style.transformOrigin).toBe('');

  fire(button, 'pointerover');
  expect(antenna.style.transformOrigin).toBe('12px 8px');
  expect(antenna.style.transformBox).toBe('view-box');
});

it('degrades cleanly when WAAPI is unavailable or throws on a keyframe property', () => {
  cleanup();
  Element.prototype.animate = undefined as unknown as typeof Element.prototype.animate;
  const noopCleanup = installIconMotion(document);
  const button = control();
  expect(() => fire(button, 'pointerover')).not.toThrow();
  noopCleanup();

  // If element.animate throws for one part, styles restore cleanly without crashing.
  Element.prototype.animate = jest.fn(() => {
    throw new Error('unsupported property');
  }) as unknown as typeof Element.prototype.animate;
  cleanup = installIconMotion(document);
  const targetBtn = control();
  const circle = targetBtn.querySelector<SVGCircleElement>('circle')!;
  expect(() => fire(targetBtn, 'pointerover')).not.toThrow();
  expect(circle.style.transformOrigin).toBe('');
  expect(circle.style.transformBox).toBe('');
});

it('removes all listeners and animations on cleanup', () => {
  const button = control();
  fire(button, 'pointerover');
  cleanup();
  expect(animations.every((a) => a.playState === 'idle')).toBe(true);
  fire(button, 'pointerover');
  expect(animations).toHaveLength(2);
});

it('supports portaled controls added after installation and isolates nested actions', () => {
  const parent = control('bot');
  const child = control();
  parent.append(child);
  fire(child, 'pointerover');
  expect(animations).toHaveLength(2);
});

it('cancels an exit before the first frame instead of auto-rewinding to the final pose', () => {
  const button = control();
  fire(button, 'pointerover');
  fire(button, 'pointerout');
  expect(animations.every((a) => a.playState === 'idle' && a.play.mock.calls.length === 1)).toBe(
    true,
  );
});

it('recognizes aliased canonical Lucide class names', () => {
  const button = control('settings2');
  button.querySelector('svg')!.classList.add('lucide-settings-2');
  fire(button, 'pointerover');
  expect(animations).toHaveLength(1);
});

it('cleans up a completed gesture with explicit timing offsets without replaying it backwards', () => {
  const { container } = render(
    createElement('button', { 'data-icon-motion-scope': 'sidebar' }, createElement(Bot)),
  );
  const button = container.querySelector('button')!;
  fire(button, 'pointerover');
  animations.forEach((animation) => {
    animation.currentTime = 720;
    animation.playState = 'finished';
  });
  fire(button, 'pointerout');
  expect(animations.every((animation) => animation.playState === 'idle')).toBe(true);
});

it('settles a half regeneration turn without spinning backwards on exit', () => {
  const button = control();
  button.querySelector('svg')!.setAttribute('data-icon-motion', 'custom-regenerate');
  fire(button, 'pointerover');
  expect(animations).toHaveLength(1);
  const animation = animations[0];
  animation.currentTime = 950;
  animation.playState = 'finished';
  fire(button, 'pointerout');
  expect(animation.playState).toBe('idle');
  expect(animation.updatePlaybackRate).not.toHaveBeenCalledWith(-1);
  fire(button, 'pointerover');
  expect(animations).toHaveLength(2);
  expect(animations[1].currentTime).toBe(0);
});
