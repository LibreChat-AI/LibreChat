import { useRef } from 'react';
import { act, render, screen } from '@testing-library/react';
import useSteady from '~/components/Exhibit/useSteady';
import ArtifactRoom from '~/routes/ArtifactRoom';
import useSidebarSlide from '../useSidebarSlide';

/** jsdom runs no transitions. These stand in for the browser's, one for each change of the width. */
class Effect {
  constructor(private widths: [number, number]) {}
  getKeyframes = () => this.widths.map((width) => ({ width: `${width}px` }));
}
class Transition {
  transitionProperty = 'width';
  effect: Effect;
  end: () => void = () => undefined;
  cancel: () => void = () => undefined;
  finished = new Promise<void>((resolve, reject) => {
    this.end = resolve;
    this.cancel = () => reject(new Error('cancelled'));
  });

  constructor(widths: [number, number]) {
    this.effect = new Effect(widths);
  }
}

let running: Transition | undefined;
let room = 0;

function Page() {
  const box = useRef<HTMLDivElement>(null);
  useSteady(box, false);
  return (
    <div>
      <div ref={box} data-testid="box" />
    </div>
  );
}

function Shell({ width }: { width: string }) {
  const aside = useRef<HTMLElement>(null);
  useSidebarSlide(aside, width);
  return (
    <div data-testid="shell">
      <aside ref={aside} />
      <ArtifactRoom>
        <Page />
      </ArtifactRoom>
    </div>
  );
}

const box = () => screen.getByTestId('box');

describe('an artifact while the sidebar slides', () => {
  const { getAnimations } = Element.prototype;

  beforeEach(() => {
    running = undefined;
    room = 700;
    Object.assign(globalThis, { CSSTransition: Transition, KeyframeEffect: Effect });
    Object.defineProperty(Element.prototype, 'getAnimations', {
      configurable: true,
      value: () => (running ? [running] : []),
    });
    /** The whole room is 1000 wide. The page has what the sidebar leaves, as `room` says. */
    jest.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1000);
    jest
      .spyOn(Element.prototype, 'getBoundingClientRect')
      .mockImplementation(() => new DOMRect(0, 0, room, 0));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    Object.defineProperty(Element.prototype, 'getAnimations', {
      configurable: true,
      value: getAnimations,
    });
  });

  it('has its final width at once when the sidebar folds, and none of its own at the end', async () => {
    const { rerender } = render(<Shell width="300px" />);
    expect(box().style.width).toBe('');
    const fold = new Transition([300, 50]);
    running = fold;
    rerender(<Shell width="50px" />);
    expect(parseFloat(box().style.width)).toBeCloseTo(950, 5);
    await act(async () => fold.end());
    expect(box().style.width).toBe('');
  });

  it('keeps its width when the sidebar opens', async () => {
    room = 950;
    const { rerender } = render(<Shell width="50px" />);
    const open = new Transition([50, 300]);
    running = open;
    rerender(<Shell width="300px" />);
    expect(box().style.width).toBe('950px');
    await act(async () => open.end());
    expect(box().style.width).toBe('');
  });

  it('keeps the larger width when a slide turns back, until the second one ends', async () => {
    const { rerender } = render(<Shell width="300px" />);
    const fold = new Transition([300, 50]);
    running = fold;
    rerender(<Shell width="50px" />);
    const open = new Transition([150, 300]);
    running = open;
    room = 850;
    rerender(<Shell width="300px" />);
    await act(async () => fold.cancel());
    expect(parseFloat(box().style.width)).toBeCloseTo(950, 5);
    await act(async () => open.end());
    expect(box().style.width).toBe('');
  });

  it('lets go when the slide is cancelled, as a drag of the edge does', async () => {
    const { rerender } = render(<Shell width="300px" />);
    const fold = new Transition([300, 50]);
    running = fold;
    rerender(<Shell width="50px" />);
    await act(async () => fold.cancel());
    expect(box().style.width).toBe('');
  });

  it('does nothing where the sidebar does not slide, nor asks for what a browser may lack', () => {
    Reflect.deleteProperty(globalThis, 'CSSTransition');
    Reflect.deleteProperty(globalThis, 'KeyframeEffect');
    const { rerender } = render(<Shell width="300px" />);
    rerender(<Shell width="50px" />);
    expect(box().style.width).toBe('');
  });
});
