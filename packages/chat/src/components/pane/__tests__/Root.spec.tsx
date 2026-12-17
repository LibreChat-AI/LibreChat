/**
 * @jest-environment jsdom
 */
import { StrictMode } from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { collectThemeWarnings, validateThemeDefinition } from 'librechat-data-provider';
import type { ThemeDefinition } from 'librechat-data-provider';
import type { ChatRootProps } from '../Root';
import { createChatBackend } from '../../../core/transport/backend';
import { fernleafTheme } from '../../../__fixtures__/theme';
import { ChatRoot } from '../Root';

/** The reference theme is a `ThemeDefinition` as a host would pass it; this fails to compile if
 *  the fixture drifts from the contract. */
const fernleaf: ThemeDefinition = fernleafTheme;

const root = () => document.querySelector('.librechat') as HTMLElement;

function prefersDark(dark: boolean) {
  return jest.spyOn(window, 'matchMedia').mockImplementation(
    (media) =>
      ({
        matches: dark && media === '(prefers-color-scheme: dark)',
        media,
        onchange: null,
        addListener() {},
        removeListener() {},
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent: () => false,
      }) satisfies MediaQueryList,
  );
}

/** A real backend over a server whose startup config names `theme` for the deployment. */
function deployment(theme: string) {
  const getStartupConfig = jest.fn(async (input: string) => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => (new URL(input).pathname === '/api/config' ? { interface: { theme } } : {}),
  }));
  Object.defineProperty(globalThis, 'fetch', { value: getStartupConfig, configurable: true });
  const backend = createChatBackend({ baseUrl: 'https://chat.example', headers: () => ({}) });
  return { backend, getStartupConfig };
}

const chat = (props: Partial<ChatRootProps>) => (
  <ChatRoot {...props}>
    <p>chat</p>
  </ChatRoot>
);

beforeEach(() => localStorage.clear());

describe('what ChatRoot read', () => {
  beforeEach(() => void jest.useFakeTimers());
  afterEach(() => void jest.useRealTimers());
  const open = async () => {
    const { backend, getStartupConfig } = deployment('clickhouse');
    const element = (mode: 'light' | 'dark') => <StrictMode>{chat({ backend, mode })}</StrictMode>;
    const { rerender, unmount } = render(element('light'));
    await waitFor(() => expect(root()).toHaveAttribute('data-theme', 'clickhouse'));
    return { unmount, getStartupConfig, redraw: () => rerender(element('dark')) };
  };

  it('is let go when the chat unmounts, with no timer left behind', async () => {
    const { unmount } = await open();
    unmount();
    /* Only what was due at once may still run. */
    await act(async () => void jest.advanceTimersByTime(0));
    expect(jest.getTimerCount()).toBe(0);
  });

  it('is kept while Strict Mode rehearses the mount', async () => {
    const { getStartupConfig, redraw } = await open();
    const reads = getStartupConfig.mock.calls.length;
    redraw();
    await act(async () => void jest.advanceTimersByTime(1000));
    expect(getStartupConfig).toHaveBeenCalledTimes(reads);
    expect(root()).toHaveAttribute('data-theme', 'clickhouse');
  });
});

describe('the reference theme', () => {
  it('is a valid definition with no warnings in either mode', () => {
    expect(validateThemeDefinition(fernleaf)).toEqual([]);
    expect(collectThemeWarnings(fernleaf)).toEqual([]);
    expect(Object.keys(fernleaf.modes).sort()).toEqual(['dark', 'light']);
  });
});

describe('ChatRoot mode', () => {
  it.each([
    ['light', false, 'light'],
    ['light', true, 'light'],
    ['dark', false, 'dark'],
    ['system', true, 'dark'],
    [undefined, true, 'dark'],
    [undefined, false, 'light'],
  ] as const)('mode %s with a dark OS %s draws %s', async (mode, dark, expected) => {
    const media = prefersDark(dark);
    render(chat({ mode }));
    await waitFor(() => expect(root()).toHaveClass(expected));
    expect(root()).not.toHaveClass(expected === 'dark' ? 'light' : 'dark');
    media.mockRestore();
  });

  it('returns to the OS preference when the mode is taken away', async () => {
    const media = prefersDark(true);
    const { rerender } = render(chat({ mode: 'light' }));
    await waitFor(() => expect(root()).toHaveClass('light'));
    rerender(chat({}));
    await waitFor(() => expect(root()).toHaveClass('dark'));
    media.mockRestore();
  });

  it('writes nothing to the page or to storage', async () => {
    render(chat({ mode: 'dark', theme: fernleaf }));
    await waitFor(() => expect(root()).toHaveAttribute('data-theme', 'fernleaf'));
    expect(document.documentElement.getAttribute('style')).toBeNull();
    expect(document.documentElement.className).toBe('');
    expect(document.documentElement).not.toHaveAttribute('data-theme');
    expect(localStorage.length).toBe(0);
  });
});

describe('ChatRoot theme', () => {
  it("uses the deployment's theme when the host passes none", async () => {
    const { backend } = deployment('clickhouse');
    render(chat({ backend, sessionKey: 'session' }));
    await waitFor(() => expect(root()).toHaveAttribute('data-theme', 'clickhouse'));
  });

  it("prefers the host's theme over the deployment's and does not ask for it", async () => {
    const { backend, getStartupConfig } = deployment('clickhouse');
    render(chat({ backend, sessionKey: 'session', theme: fernleaf }));
    await waitFor(() => expect(root()).toHaveAttribute('data-theme', 'fernleaf'));
    expect(getStartupConfig).not.toHaveBeenCalled();
  });

  it('ignores an invalid host theme whole rather than applying part of it', async () => {
    const { backend } = deployment('clickhouse');
    const invalid: ThemeDefinition = {
      version: 1,
      name: 'broken',
      modes: { light: { colors: { 'rgb-text-primary': 'not a color' } } },
    };
    render(chat({ backend, sessionKey: 'session', theme: invalid, mode: 'light' }));
    await waitFor(() => expect(root()).toHaveAttribute('data-theme', 'clickhouse'));
    expect(root().style.getPropertyValue('--text-primary')).not.toBe('not a color');
  });

  it("resolves roles a theme leaves out against the mode's defaults", async () => {
    const lightOnly: ThemeDefinition = {
      version: 1,
      name: 'light-only',
      modes: { light: { colors: { 'rgb-surface-canvas': '241 247 242' } } },
    };
    const { rerender } = render(chat({ theme: lightOnly, mode: 'light' }));
    await waitFor(() =>
      expect(root().style.getPropertyValue('--surface-canvas')).toBe('241 247 242'),
    );
    rerender(chat({ theme: lightOnly, mode: 'dark' }));
    await waitFor(() => expect(root()).toHaveClass('dark'));
    expect(root().style.getPropertyValue('--surface-canvas')).not.toBe('241 247 242');
  });
});
