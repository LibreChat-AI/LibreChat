import { createElement } from 'react';
import { Bot } from 'lucide-react';
import { render } from '@testing-library/react';
import { installIconMotion } from './controller';

function animationMock() {
  return {
    playState: 'running',
    currentTime: 0,
    playbackRate: 1,
    onfinish: null,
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
let animations: ReturnType<typeof animationMock>[];
let media: { matches: boolean; addEventListener: jest.Mock; removeEventListener: jest.Mock };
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
  media = { matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() };
  window.matchMedia = jest.fn(() => media) as typeof window.matchMedia;
  Element.prototype.animate = jest.fn(() => {
    const animation = animationMock();
    animations.push(animation);
    return animation;
  }) as typeof Element.prototype.animate;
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
it('keeps keyboard focus active after pointer exit and preserves speed on keyboard press', () => {
  const button = control();
  button.focus();
  fire(button, 'pointerover');
  animations.forEach((a) => {
    a.currentTime = 90;
  });
  fire(button, 'pointerout');
  expect(animations.every((a) => a.playbackRate === 1)).toBe(true);
  button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  expect(animations.every((a) => a.playbackRate === 1)).toBe(true);
  button.blur();
  expect(animations.every((a) => a.playbackRate < 0)).toBe(true);
});
it('excludes chevrons, disabled controls, decorative icons and touch hover', () => {
  fire(control('chevron-down'), 'pointerover');
  const disabled = control();
  disabled.disabled = true;
  fire(disabled, 'pointerover');
  const touch = control();
  fire(touch, 'pointerover', { pointerType: 'touch' });
  const decoration = document.createElement('div');
  decoration.innerHTML = control().innerHTML;
  document.body.append(decoration);
  fire(decoration, 'pointerover');
  expect(animations).toHaveLength(0);
});
it('cancels existing motion when reduced motion is enabled and prevents future motion', () => {
  fire(control(), 'pointerover');
  media.matches = true;
  media.addEventListener.mock.calls[0][1]();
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
it('cancels the old hover when an icon changes state', async () => {
  const button = control();
  fire(button, 'pointerover');
  button.querySelector('svg')!.setAttribute('data-icon-motion', 'off');
  await Promise.resolve();
  expect(animations.every((a) => a.playState === 'idle')).toBe(true);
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
