import userEvent from '@testing-library/user-event';
import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import Radio from './Radio';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const FIVE = [
  { value: 'hourly', label: 'Hourly' },
  { value: 'daily', label: 'Daily' },
  { value: 'weekdays', label: 'Weekdays' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'cron', label: 'Custom' },
];

const group = (): HTMLElement => screen.getByRole('radiogroup');

describe('Radio', () => {
  it('exposes every option as a radio and marks the selected one', () => {
    render(<Radio options={FIVE} value="weekly" aria-labelledby="lbl" />);

    expect(screen.getAllByRole('radio')).toHaveLength(5);
    expect(screen.getByRole('radio', { name: 'Weekly' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: 'Daily' })).toHaveAttribute('aria-checked', 'false');
  });

  it('sits on the deeper secondary surface, with the selected segment lifted on the primary one', () => {
    const { container } = render(<Radio options={FIVE} value="weekly" aria-labelledby="lbl" />);

    expect(group()).toHaveClass('bg-surface-secondary');
    expect(group()).not.toHaveClass('bg-surface-tertiary');
    expect(container.querySelector('.bg-surface-primary')).not.toBeNull();
  });

  it('lightens the track, with a pill between it and the default, for the raised tone, leaving the default as it was', async () => {
    const { container, rerender } = render(
      <Radio options={FIVE} value="weekly" tone="raised" aria-labelledby="lbl" />,
    );
    expect(group()).toHaveClass('bg-surface-tertiary');
    expect(group()).not.toHaveClass('bg-surface-secondary');
    expect(await screen.findByRole('radio', { name: 'Weekly' })).toBeInTheDocument();
    expect(container.querySelector('.pointer-events-none')).toHaveClass('bg-surface-primary-alt');

    rerender(<Radio options={FIVE} value="weekly" aria-labelledby="lbl" />);
    expect(group()).toHaveClass('bg-surface-secondary');
    expect(container.querySelector('.pointer-events-none')).toHaveClass('bg-surface-primary');
  });

  it('keeps the segments on one row by default', () => {
    // The default must stay exactly as it was: every existing group relies on the
    // single-row layout and its indicator stretched between the container's insets.
    render(<Radio options={FIVE} value="daily" fullWidth />);

    expect(group().className).not.toContain('flex-wrap');
  });

  it('lets the segments flow onto a second row when asked', () => {
    // Each segment has a hard minimum width (px-4 plus a whitespace-nowrap label),
    // so without this five of them overflow a phone-width dialog and the choices
    // past the edge cannot be reached.
    render(<Radio options={FIVE} value="daily" fullWidth wrap />);

    expect(group().className).toContain('flex-wrap');
  });
});

describe('Radio keyboard navigation', () => {
  it('uses a roving tabIndex and focuses the first option when no value matches', () => {
    const { rerender } = render(<Radio options={FIVE} value="weekly" />);
    const radios = screen.getAllByRole('radio');

    expect(radios[0]).toHaveAttribute('tabIndex', '-1');
    expect(radios[3]).toHaveAttribute('tabIndex', '0');
    expect(radios[4]).toHaveAttribute('tabIndex', '-1');

    rerender(<Radio options={FIVE} value="missing" />);
    expect(screen.getAllByRole('radio')[0]).toHaveAttribute('tabIndex', '0');
    expect(screen.getAllByRole('radio')[1]).toHaveAttribute('tabIndex', '-1');
  });

  it('moves forward with ArrowRight and ArrowDown, moving focus to the new selection', () => {
    const onChange = jest.fn();
    render(<Radio options={FIVE} value="daily" onChange={onChange} />);

    const daily = screen.getByRole('radio', { name: 'Daily' });
    const weekdays = screen.getByRole('radio', { name: 'Weekdays' });
    daily.focus();

    const arrowRight = createEvent.keyDown(daily, { key: 'ArrowRight' });
    fireEvent(daily, arrowRight);

    expect(arrowRight.defaultPrevented).toBe(true);
    expect(onChange).toHaveBeenCalledWith('weekdays');
    expect(weekdays).toHaveAttribute('aria-checked', 'true');
    expect(document.activeElement).toBe(weekdays);

    daily.focus();
    fireEvent.keyDown(daily, { key: 'ArrowDown' });
    expect(onChange).toHaveBeenLastCalledWith('weekdays');
    expect(document.activeElement).toBe(weekdays);
  });

  it('swaps ArrowLeft and ArrowRight inside an RTL container', () => {
    const onChange = jest.fn();
    render(
      <div dir="rtl" style={{ direction: 'rtl' }}>
        <Radio options={FIVE} value="daily" onChange={onChange} />
      </div>,
    );

    const daily = screen.getByRole('radio', { name: 'Daily' });
    daily.focus();
    fireEvent.keyDown(daily, { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenLastCalledWith('weekdays');

    screen.getByRole('radio', { name: 'Weekdays' }).focus();
    fireEvent.keyDown(screen.getByRole('radio', { name: 'Weekdays' }), { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith('daily');
  });

  it('moves backward with ArrowLeft and ArrowUp, wrapping in both directions', () => {
    const onChange = jest.fn();
    render(<Radio options={FIVE} value="daily" onChange={onChange} />);

    const first = screen.getByRole('radio', { name: 'Hourly' });
    const daily = screen.getByRole('radio', { name: 'Daily' });
    const last = screen.getByRole('radio', { name: 'Custom' });

    daily.focus();
    fireEvent.keyDown(daily, { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenLastCalledWith('hourly');
    expect(document.activeElement).toBe(first);

    daily.focus();
    fireEvent.keyDown(daily, { key: 'ArrowUp' });
    expect(onChange).toHaveBeenLastCalledWith('hourly');
    expect(document.activeElement).toBe(first);

    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenLastCalledWith('cron');
    expect(document.activeElement).toBe(last);

    last.focus();
    fireEvent.keyDown(last, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith('hourly');
    expect(document.activeElement).toBe(first);
  });

  it('moves to the first and last options with Home and End', async () => {
    const user = userEvent.setup();
    const onChange = jest.fn();
    render(<Radio options={FIVE} value="weekdays" onChange={onChange} />);

    const first = screen.getByRole('radio', { name: 'Hourly' });
    const middle = screen.getByRole('radio', { name: 'Weekdays' });
    const last = screen.getByRole('radio', { name: 'Custom' });

    middle.focus();
    await user.keyboard('{Home}');
    expect(onChange).toHaveBeenLastCalledWith('hourly');
    expect(document.activeElement).toBe(first);

    first.focus();
    await user.keyboard('{End}');
    expect(onChange).toHaveBeenLastCalledWith('cron');
    expect(document.activeElement).toBe(last);
  });

  it('does not fire onChange when Home lands on the already-checked first option', async () => {
    const user = userEvent.setup();
    const onChange = jest.fn();
    render(<Radio options={FIVE} value="hourly" onChange={onChange} />);

    const first = screen.getByRole('radio', { name: 'Hourly' });
    first.focus();
    await user.keyboard('{Home}');

    expect(onChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(first);
  });

  it('does not fire onChange when End lands on the already-checked last option', async () => {
    const user = userEvent.setup();
    const onChange = jest.fn();
    render(<Radio options={FIVE} value="cron" onChange={onChange} />);

    const last = screen.getByRole('radio', { name: 'Custom' });
    last.focus();
    await user.keyboard('{End}');

    expect(onChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(last);
  });

  it('ignores keys other than the six navigation keys', async () => {
    const user = userEvent.setup();
    const onChange = jest.fn();
    render(<Radio options={FIVE} value="daily" onChange={onChange} />);

    const daily = screen.getByRole('radio', { name: 'Daily' });
    daily.focus();
    await user.keyboard('{Escape}');

    expect(onChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(daily);
  });

  it('does nothing when disabled or when there is only one option', () => {
    const disabledOnChange = jest.fn();
    const { unmount } = render(
      <Radio options={FIVE} value="daily" onChange={disabledOnChange} disabled />,
    );
    const disabledDaily = screen.getByRole('radio', { name: 'Daily' });

    fireEvent.keyDown(disabledDaily, { key: 'ArrowRight' });
    expect(disabledOnChange).not.toHaveBeenCalled();
    unmount();

    const singleOnChange = jest.fn();
    render(
      <Radio options={[{ value: 'only', label: 'Only' }]} value="only" onChange={singleOnChange} />,
    );
    const only = screen.getByRole('radio', { name: 'Only' });
    only.focus();

    fireEvent.keyDown(only, { key: 'ArrowRight' });
    expect(singleOnChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(only);
  });
});

describe('Radio composited indicator motion', () => {
  const originalResizeObserver = global.ResizeObserver;
  const originalMatchMedia = window.matchMedia;

  function mockSegmentMetrics(
    button: HTMLElement,
    {
      left,
      top = 0,
      width,
      height = 34,
    }: { left: number; top?: number; width: number; height?: number },
  ) {
    Object.defineProperty(button, 'offsetLeft', { configurable: true, value: left });
    Object.defineProperty(button, 'offsetTop', { configurable: true, value: top });
    Object.defineProperty(button, 'offsetWidth', { configurable: true, value: width });
    Object.defineProperty(button, 'offsetHeight', { configurable: true, value: height });
  }

  afterEach(() => {
    global.ResizeObserver = originalResizeObserver;
    window.matchMedia = originalMatchMedia;
  });

  it('uses no transition-all class and animates selection changes via WAAPI transform FLIP', () => {
    const resizeCallbacks: ResizeObserverCallback[] = [];
    global.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const animateMock = jest.fn(() => {
      const anim = {
        playState: 'running',
        cancel: jest.fn(),
        onfinish: null as null | (() => void),
        oncancel: null as null | (() => void),
      };
      return anim as unknown as Animation;
    });

    const { container } = render(<Radio options={FIVE} value="hourly" />);
    const indicator = container.querySelector('[role="radiogroup"] > div') as HTMLElement;
    expect(indicator).not.toBeNull();
    expect(indicator).toHaveAttribute('aria-hidden', 'true');
    expect(indicator).toHaveClass('origin-top-left');
    expect(indicator.className).not.toContain('transition-all');
    expect(indicator.className).not.toContain('duration-300');

    const radios = screen.getAllByRole('radio');
    mockSegmentMetrics(radios[0], { left: 3, width: 70 });
    mockSegmentMetrics(radios[1], { left: 73, width: 140 });
    indicator.animate = animateMock as unknown as typeof indicator.animate;

    // Initial layout measure via ResizeObserver snaps without animating
    resizeCallbacks.forEach((cb) => cb([], {} as ResizeObserver));
    expect(animateMock).not.toHaveBeenCalled();
    expect(indicator.style.width).toBe('70px');
    expect(indicator.style.transform).toBe('translate3d(3px, 0, 0)');

    // Selection switch triggers compositor-only transform FLIP (scaleX = 70 / 140 = 0.5 -> 1)
    fireEvent.click(radios[1]);
    expect(indicator.style.width).toBe('140px');
    expect(indicator.style.transform).toBe('translate3d(73px, 0, 0)');
    expect(animateMock).toHaveBeenCalledTimes(1);
    expect(animateMock).toHaveBeenCalledWith(
      [
        { transform: 'translate3d(3px, 0, 0) scaleX(0.5)' },
        { transform: 'translate3d(73px, 0, 0) scaleX(1)' },
      ],
      expect.objectContaining({ duration: 200 }),
    );
  });

  it('cancels an in-flight animation on rapid interruption and snaps under reduced motion', () => {
    const resizeCallbacks: ResizeObserverCallback[] = [];
    global.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const cancelSpy = jest.fn();
    const animateMock = jest.fn<Animation, [Keyframe[], KeyframeAnimationOptions | undefined]>(
      () =>
        ({
          playState: 'running',
          cancel: cancelSpy,
          onfinish: null,
          oncancel: null,
        }) as unknown as Animation,
    );

    const { container } = render(<Radio options={FIVE} value="hourly" />);
    const groupEl = container.querySelector('[role="radiogroup"]') as HTMLElement;
    const indicator = container.querySelector('[role="radiogroup"] > div') as HTMLElement;
    const radios = screen.getAllByRole('radio');
    Object.defineProperty(groupEl, 'offsetWidth', { configurable: true, value: 400 });
    Object.defineProperty(groupEl, 'offsetHeight', { configurable: true, value: 40 });
    groupEl.getBoundingClientRect = () =>
      ({
        left: 10,
        top: 20,
        width: 400,
        height: 40,
        right: 410,
        bottom: 60,
        x: 10,
        y: 20,
        toJSON: () => ({}),
      }) as DOMRect;
    indicator.getBoundingClientRect = () =>
      ({
        left: 45,
        top: 23,
        width: 90,
        height: 34,
        right: 135,
        bottom: 57,
        x: 45,
        y: 23,
        toJSON: () => ({}),
      }) as DOMRect;

    mockSegmentMetrics(radios[0], { left: 3, width: 70 });
    mockSegmentMetrics(radios[1], { left: 73, width: 100 });
    mockSegmentMetrics(radios[2], { left: 173, width: 110 });
    indicator.animate = animateMock as unknown as typeof indicator.animate;

    // Seed resting layout measurement
    resizeCallbacks.forEach((cb) => cb([], {} as ResizeObserver));
    fireEvent.click(radios[1]);
    expect(animateMock).toHaveBeenCalledTimes(1);

    // Rapid second click mid-flight cancels prior animation and starts from in-flight left (45 - 10 = 35)
    fireEvent.click(radios[2]);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(animateMock).toHaveBeenCalledTimes(2);
    expect(String(animateMock.mock.calls[1]?.[0]?.[0]?.transform)).toContain(
      'translate3d(35px, 0, 0)',
    );

    // Under prefers-reduced-motion: reduce, selection snaps without calling animate()
    window.matchMedia = jest.fn().mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addListener: jest.fn(),
      removeListener: jest.fn(),
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      dispatchEvent: jest.fn(),
    }));
    animateMock.mockClear();
    fireEvent.click(radios[0]);
    expect(animateMock).not.toHaveBeenCalled();
    expect(indicator.style.transform).toBe('translate3d(3px, 0, 0)');
  });

  it('reuses one ResizeObserver across selection changes and snaps wrapped padded geometry', () => {
    let observerInstantiations = 0;
    const resizeCallbacks: ResizeObserverCallback[] = [];
    global.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerInstantiations += 1;
        resizeCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const { container, rerender } = render(
      <Radio options={FIVE} value="hourly" wrap className="p-1" />,
    );
    const indicator = container.querySelector('[role="radiogroup"] > div') as HTMLElement;
    const radios = screen.getAllByRole('radio');
    mockSegmentMetrics(radios[0], { left: 4, top: 4, width: 80, height: 34 });
    mockSegmentMetrics(radios[4], { left: 4, top: 42, width: 96, height: 34 });

    expect(observerInstantiations).toBe(1);
    fireEvent.click(radios[4]);
    expect(observerInstantiations).toBe(1);
    expect(indicator.style.width).toBe('96px');
    expect(indicator.style.height).toBe('34px');
    expect(indicator.style.transform).toBe('translate3d(4px, 42px, 0)');

    // Resize updates geometry directly
    mockSegmentMetrics(radios[4], { left: 100, top: 42, width: 112, height: 34 });
    resizeCallbacks.forEach((cb) => cb([], {} as ResizeObserver));
    expect(indicator.style.width).toBe('112px');
    expect(indicator.style.transform).toBe('translate3d(100px, 42px, 0)');

    // Reordering options while keeping the same selected value snaps instead of animating
    const animateSpy = jest.fn();
    indicator.animate = animateSpy as unknown as typeof indicator.animate;
    const reordered = [FIVE[4], ...FIVE.slice(0, 4)];
    rerender(<Radio options={reordered} value="monthly" wrap className="p-1" />);
    expect(animateSpy).not.toHaveBeenCalled();
  });
});
