import fitViewport from '../fitViewport';

const HEIGHT = '--shell-visible-height';
const TOP = '--shell-visible-top';

function setup(touch = true) {
  const viewport = Object.assign(new EventTarget(), { height: 844, scale: 1, pageTop: 0 });
  jest.replaceProperty(window, 'innerHeight', 844);
  const original = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
  const media = window.matchMedia('(any-pointer: coarse)');
  jest.spyOn(window, 'matchMedia').mockReturnValue({ ...media, matches: touch });
  const shell = document.createElement('div');
  const cleanup = fitViewport(shell);
  return {
    viewport,
    read: () => [shell.style.getPropertyValue(HEIGHT), shell.style.getPropertyValue(TOP)],
    dispatch: (event = 'resize', target: EventTarget = viewport) => {
      target.dispatchEvent(new Event(event));
      jest.advanceTimersByTime(16);
    },
    cleanup: () => {
      cleanup();
      if (original) {
        Object.defineProperty(window, 'visualViewport', original);
      } else {
        Reflect.deleteProperty(window, 'visualViewport');
      }
    },
  };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

it('fits the keyboard viewport, tracks panning, and restores the native size', () => {
  const { viewport, read, dispatch, cleanup } = setup();
  try {
    expect(read()).toEqual(['', '']);
    viewport.height = 430.5;
    dispatch();
    expect(read()).toEqual(['430.5px', '']);
    viewport.pageTop = 37;
    dispatch('scroll');
    expect(read()).toEqual(['430.5px', '37px']);
    viewport.pageTop = 42;
    dispatch('scroll', window);
    expect(read()).toEqual(['430.5px', '42px']);
    viewport.height = 844;
    viewport.pageTop = 0;
    dispatch();
    expect(read()).toEqual(['', '']);
  } finally {
    cleanup();
  }
});

it('leaves native resizing and pinch zoom alone and cancels a queued update on cleanup', () => {
  const { viewport, read, dispatch, cleanup } = setup();
  try {
    window.innerHeight = viewport.height = 430;
    dispatch('resize', window);
    expect(read()).toEqual(['', '']);
    window.innerHeight = 844;
    dispatch();
    expect(read()).toEqual(['430px', '']);
    viewport.scale = 1.5;
    dispatch();
    expect(read()).toEqual(['', '']);
    viewport.scale = 1;
    viewport.dispatchEvent(new Event('resize'));
  } finally {
    cleanup();
  }
  dispatch();
  expect(read()).toEqual(['', '']);
});

it('does not resize the shell on a fine-pointer device', () => {
  const { viewport, read, dispatch, cleanup } = setup(false);
  try {
    viewport.height = 430;
    dispatch();
    expect(read()).toEqual(['', '']);
  } finally {
    cleanup();
  }
});
