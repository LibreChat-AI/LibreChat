import { getBrowserSTTBlock } from './speech';

type Globals = { webkitSpeechRecognition?: unknown };

describe('getBrowserSTTBlock', () => {
  afterEach(() => {
    delete (window as Globals).webkitSpeechRecognition;
    delete (navigator as { brave?: unknown }).brave;
    document.documentElement.style.removeProperty('--arc-palette-title');
  });

  /** Regression: Brave and Arc expose the API but cannot reach a speech service, so the mic failed silently. */
  it('rejects Brave, Arc and browsers without the API, and accepts a plain Chromium', () => {
    expect(getBrowserSTTBlock()).toBe('api');

    (window as Globals).webkitSpeechRecognition = function Recognition() {};
    expect(getBrowserSTTBlock()).toBeNull();

    document.documentElement.style.setProperty('--arc-palette-title', '#fff');
    expect(getBrowserSTTBlock()).toBe('arc');
    document.documentElement.style.removeProperty('--arc-palette-title');

    Object.defineProperty(navigator, 'brave', { configurable: true, value: { isBrave: () => {} } });
    expect(getBrowserSTTBlock()).toBe('brave');
  });
});
