/**
 * @jest-environment jsdom
 */
import { StrictMode } from 'react';
import { act, render, screen } from '@testing-library/react';
import { PortalProvider, ThemeProvider } from '@librechat/client';
import { ClickUIProvider, useCUITheme, usePortalContainer } from '@clickhouse/click-ui';
import type { ReactElement, ReactNode } from 'react';
import type { Mode } from '../Theme';
import { Theme, useMode } from '../Theme';

const ATTRIBUTE = 'data-cui-theme';
const root = document.documentElement;

/** A system preference a test can change. */
class Preference extends EventTarget implements MediaQueryList {
  media = '(prefers-color-scheme: dark)';
  onchange = null;
  addListener = jest.fn();
  removeListener = jest.fn();

  constructor(public matches: boolean) {
    super();
  }

  change(matches: boolean) {
    this.matches = matches;
    this.dispatchEvent(new Event('change'));
  }
}

function prefer(dark: boolean): Preference {
  const preference = new Preference(dark);
  const other = new Preference(false);
  window.matchMedia = jest.fn((query: string) => (query === preference.media ? preference : other));
  return preference;
}

function Probe({ name = 'probe' }: { name?: string }): ReactElement {
  const portal = usePortalContainer();
  return (
    <output
      data-testid={name}
      data-theme={useCUITheme().name}
      data-portal-theme={portal?.dataset.cuiTheme}
      data-portal-parent={portal?.parentElement?.id || portal?.parentElement?.tagName}
    />
  );
}

function Card({ children }: { children?: ReactNode }): ReactElement {
  return <Theme mode={useMode()}>{children}</Theme>;
}

/** Lets the work a card leaves for after its cleanup run. */
const settle = () => act(async () => Promise.resolve());

beforeEach(() => {
  localStorage.clear();
  root.removeAttribute('class');
  root.removeAttribute(ATTRIBUTE);
  prefer(false);
});

describe('the theme of a card', () => {
  it.each(['light', 'dark'] as const)('follows a %s chat and is not stored', (mode) => {
    render(
      <ThemeProvider initialTheme={mode}>
        <Card>
          <Probe />
        </Card>
      </ThemeProvider>,
    );
    const probe = screen.getByTestId('probe');
    expect(probe).toHaveAttribute('data-theme', mode);
    expect(probe.closest(`[${ATTRIBUTE}]`)).toHaveAttribute(ATTRIBUTE, mode);
    expect(localStorage.getItem('cui-theme')).toBeNull();
  });

  it('follows the system while it changes', () => {
    const preference = prefer(false);
    render(
      <ThemeProvider initialTheme="system">
        <Card>
          <Probe />
        </Card>
      </ThemeProvider>,
    );
    expect(screen.getByTestId('probe')).toHaveAttribute('data-theme', 'light');
    act(() => preference.change(true));
    expect(screen.getByTestId('probe')).toHaveAttribute('data-theme', 'dark');
  });

  it('reaches the menus, which open in the element the chat names', () => {
    const { unmount } = render(
      <ThemeProvider initialTheme="dark">
        <Card>
          <Probe />
        </Card>
      </ThemeProvider>,
    );
    expect(screen.getByTestId('probe')).toHaveAttribute('data-portal-theme', 'dark');
    expect(screen.getByTestId('probe')).toHaveAttribute('data-portal-parent', 'BODY');
    unmount();

    const container = document.createElement('div');
    container.id = 'chat';
    document.body.append(container);
    render(
      <PortalProvider container={container}>
        <Card>
          <Probe />
        </Card>
      </PortalProvider>,
    );
    expect(screen.getByTestId('probe')).toHaveAttribute('data-portal-parent', 'chat');
    container.remove();
  });
});

/** Click UI marks `<html>` with its theme and takes the mark away again; a page may have its own. */
describe.each([
  ['a page without Click UI', null],
  ['a dark Click UI page', 'dark'],
])('on %s, the root element', (_name, own) => {
  const draw = (modes: Mode[]) => (
    <StrictMode>
      {modes.map((mode, i) => (
        <Theme key={i} mode={mode}>
          <Probe name={`card-${i}`} />
        </Theme>
      ))}
    </StrictMode>
  );
  const expectOwn = () => expect(root.getAttribute(ATTRIBUTE)).toBe(own);

  beforeEach(() => {
    if (own) {
      root.setAttribute(ATTRIBUTE, own);
    }
  });

  it('is unchanged while cards mount, change mode and unmount', async () => {
    const { rerender, unmount } = render(draw(['light']));
    expectOwn();
    rerender(draw(['light', 'light']));
    expectOwn();
    rerender(draw(['dark', 'dark']));
    expectOwn();
    rerender(draw(['light']));
    await settle();
    expectOwn();
    expect(screen.getByTestId('card-0')).toHaveAttribute('data-theme', 'light');
    unmount();
    await settle();
    expectOwn();
  });

  it('keeps a change the page makes while a card is there', async () => {
    const { rerender, unmount } = render(draw(['light']));
    root.setAttribute(ATTRIBUTE, 'light');
    rerender(draw(['dark']));
    expect(root).toHaveAttribute(ATTRIBUTE, 'light');
    unmount();
    await settle();
    expect(root).toHaveAttribute(ATTRIBUTE, 'light');
  });
});

it('leaves a host that draws the card inside its own Click UI in its mode', async () => {
  const page = (mode: Mode, card: boolean) => (
    <ClickUIProvider theme={mode} persistTheme={false}>
      {card && (
        <Theme mode="light">
          <Probe />
        </Theme>
      )}
    </ClickUIProvider>
  );
  const { rerender } = render(page('dark', false));
  expect(root).toHaveAttribute(ATTRIBUTE, 'dark');
  rerender(page('dark', true));
  expect(root).toHaveAttribute(ATTRIBUTE, 'dark');
  rerender(page('light', true));
  await settle();
  expect(root).toHaveAttribute(ATTRIBUTE, 'light');
  rerender(page('dark', false));
  await settle();
  expect(root).toHaveAttribute(ATTRIBUTE, 'dark');
});
