import { createPresence } from '../presence';

const MINUTE = 60_000;

describe('createPresence', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('believes another version only after it alone has answered for a minute', () => {
    const onChange = jest.fn();
    const presence = createPresence(onChange);
    presence.seen(true);
    jest.advanceTimersByTime(MINUTE - 1);
    expect(onChange).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(onChange.mock.calls).toEqual([[true]]);
  });

  it('stays quiet while both versions answer in turns, and speaks once afterwards', () => {
    const onChange = jest.fn();
    const presence = createPresence(onChange);
    for (let i = 0; i < 40; i += 1) {
      presence.seen(i % 2 === 0);
      jest.advanceTimersByTime(20_000);
    }
    expect(onChange).not.toHaveBeenCalled();
    for (let i = 0; i < 10; i += 1) {
      presence.seen(true);
      jest.advanceTimersByTime(20_000);
    }
    expect(onChange.mock.calls).toEqual([[true]]);
  });

  it('takes it back only when its own version alone has answered for a minute', () => {
    const onChange = jest.fn();
    const presence = createPresence(onChange);
    presence.seen(true);
    jest.advanceTimersByTime(MINUTE);
    presence.seen(false);
    jest.advanceTimersByTime(MINUTE / 2);
    presence.seen(true);
    jest.advanceTimersByTime(MINUTE * 2);
    expect(onChange.mock.calls).toEqual([[true]]);
    presence.seen(false);
    jest.advanceTimersByTime(MINUTE);
    expect(onChange.mock.calls).toEqual([[true], [false]]);
  });

  it('says so at once on an eager page that has not seen its own version for a minute', () => {
    const onChange = jest.fn();
    const presence = createPresence(onChange);
    jest.advanceTimersByTime(MINUTE * 10);
    presence.seen(true, true);
    jest.advanceTimersByTime(0);
    expect(onChange.mock.calls).toEqual([[true]]);
  });

  it('forgets on reset', () => {
    const onChange = jest.fn();
    const presence = createPresence(onChange);
    presence.seen(true);
    presence.reset();
    jest.advanceTimersByTime(MINUTE);
    expect(onChange).not.toHaveBeenCalled();
    presence.seen(true);
    jest.advanceTimersByTime(MINUTE);
    presence.reset();
    expect(onChange.mock.calls).toEqual([[true], [false]]);
  });
});
