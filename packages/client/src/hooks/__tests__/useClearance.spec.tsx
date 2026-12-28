import { useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import useClearance from '../useClearance';

/** The parts of the page as they lie on an 800 by 600 screen. */
function place(element: HTMLElement, left: number, top: number, right: number, bottom: number) {
  element.getBoundingClientRect = () =>
    ({ left, top, right, bottom, width: right - left, height: bottom - top }) as DOMRect;
}

function Page({ box, full }: { box: [number, number, number, number]; full: number }) {
  const [toasts, setToasts] = useState<HTMLElement | null>(null);
  useClearance(toasts, true, { current: 60, full });
  return (
    <>
      <div data-toast-clear="" ref={(node) => node && place(node, ...box)} />
      <div
        data-testid="toasts"
        ref={(node) => {
          if (node) {
            place(node, 0, 600, 380, 600);
            setToasts(node);
          }
        }}
      />
    </>
  );
}

const clearance = () => screen.getByTestId('toasts').style.getPropertyValue('--toast-clearance');

describe('useClearance', () => {
  test.each([
    { name: 'a message box at the bottom', box: [100, 480, 700, 580], full: 180, space: '120px' },
    { name: 'one with no room below it', box: [100, 300, 700, 440], full: 180, space: '300px' },
    { name: 'one with room below it', box: [100, 200, 700, 300], full: 180, space: '0px' },
    { name: 'one beside the toasts', box: [400, 480, 800, 580], full: 180, space: '0px' },
    { name: 'one as tall as the screen', box: [0, 10, 800, 590], full: 180, space: '540px' },
  ] as const)('$name leaves $space below the toasts', ({ box, full, space }) => {
    render(<Page box={[...box]} full={full} />);
    expect(clearance()).toBe(space);
  });

  test('a panel leaves the message box of the panel above it alone', () => {
    function Panels() {
      const [panel, setPanel] = useState<HTMLElement | null>(null);
      const [notice, setNotice] = useState<HTMLElement | null>(null);
      useClearance(notice, panel != null, { current: 60, full: 180 }, panel);
      return (
        <>
          <div data-toast-clear="" ref={(node) => node && place(node, 0, 380, 380, 480)} />
          <div ref={setPanel}>
            <div
              data-testid="toasts"
              ref={(node) => {
                if (node) {
                  place(node, 0, 600, 380, 600);
                  setNotice(node);
                }
              }}
            />
          </div>
        </>
      );
    }
    render(<Panels />);
    expect(clearance()).toBe('0px');
  });

  test('toasts that grow without a render stay on screen', async () => {
    let height = 60;
    function Growing() {
      const [toasts, setToasts] = useState<HTMLElement | null>(null);
      useClearance(toasts, true, () => ({ current: height, full: height }));
      return (
        <>
          <div data-toast-clear="" ref={(node) => node && place(node, 0, 10, 800, 590)} />
          <div
            data-testid="toasts"
            ref={(node) => {
              if (node) {
                place(node, 0, 600, 380, 600);
                setToasts(node);
              }
            }}
          />
        </>
      );
    }
    render(<Growing />);
    expect(clearance()).toBe('540px');
    height = 100;
    await waitFor(() => expect(clearance()).toBe('500px'));
  });
});
