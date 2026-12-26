import type { SettingsCheck } from '../settings';
import { createSettingsWatch } from '../settings';

const MINUTE = 60_000;
const reply = (settings: string, applied?: boolean) => ({ app: 'app', settings, applied });

describe('createSettingsWatch', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const setup = (result: SettingsCheck | null) => {
    const presence = { seen: jest.fn(), reset: jest.fn() };
    const check = jest.fn(async (): Promise<SettingsCheck | null> => result);
    const watch = createSettingsWatch(presence, check, () => 0.5);
    return { presence, check, watch };
  };

  it('asks nothing while the settings it loaded are the ones served', async () => {
    const { watch, check, presence } = setup(null);
    watch.seen(reply('early'));
    watch.seen(reply('one', true));
    for (let i = 0; i < 20; i += 1) {
      watch.seen(reply('one'));
      await jest.advanceTimersByTimeAsync(MINUTE);
    }
    expect(check).not.toHaveBeenCalled();
    expect(presence.seen).not.toHaveBeenCalledWith(true);
  });

  it('compares once for a new code and stays quiet when nothing differs', async () => {
    const { watch, check, presence } = setup({ settings: 'two', differs: false });
    watch.seen(reply('one', true));
    watch.seen(reply('two'));
    watch.seen(reply('two'));
    await jest.advanceTimersByTimeAsync(MINUTE / 2);
    expect(check).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 20; i += 1) {
      watch.seen(reply(i % 2 ? 'one' : 'two'));
      await jest.advanceTimersByTimeAsync(MINUTE);
    }
    expect(check).toHaveBeenCalledTimes(1);
    expect(presence.seen).not.toHaveBeenCalledWith(true);
  });

  it('reports a real difference, and the way back when the old settings return', async () => {
    const { watch, presence } = setup({ settings: 'two', differs: true });
    watch.seen(reply('one', true));
    watch.seen(reply('two'));
    await jest.advanceTimersByTimeAsync(MINUTE);
    expect(presence.seen).toHaveBeenLastCalledWith(true);
    watch.seen(reply('one'));
    expect(presence.seen).toHaveBeenLastCalledWith(false);
  });

  it('compares at most once in five minutes, also when the comparison fails', async () => {
    const { watch, check } = setup(null);
    check.mockRejectedValue(new Error('offline'));
    watch.seen(reply('one', true));
    for (let i = 0; i < 10 * 6; i += 1) {
      watch.seen(reply(`code-${i}`));
      await jest.advanceTimersByTimeAsync(MINUTE / 6);
    }
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('asks again when a comparison came to no conclusion', async () => {
    const { watch, check, presence } = setup(null);
    watch.seen(reply('one', true));
    watch.seen(reply('two'));
    await jest.advanceTimersByTimeAsync(MINUTE);
    expect(presence.seen).not.toHaveBeenCalled();
    check.mockResolvedValue({ settings: 'two', differs: true });
    watch.seen(reply('two'));
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(check).toHaveBeenCalledTimes(2);
    expect(presence.seen).toHaveBeenLastCalledWith(true);
  });

  it('drops a running comparison when the app loads other settings, and compares again', async () => {
    const { watch, check, presence } = setup(null);
    let finish = (_result: SettingsCheck) => {};
    check.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    watch.seen(reply('one', true));
    watch.seen(reply('two'));
    await jest.advanceTimersByTimeAsync(MINUTE);
    expect(check).toHaveBeenCalledTimes(1);
    watch.seen(reply('two', true));
    finish({ settings: 'two', differs: true });
    await jest.advanceTimersByTimeAsync(0);
    expect(presence.seen).not.toHaveBeenCalled();

    check.mockResolvedValue({ settings: 'two', differs: false });
    watch.seen(reply('two'));
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(check).toHaveBeenCalledTimes(2);
    expect(presence.seen).toHaveBeenCalledTimes(1);
    expect(presence.seen).toHaveBeenLastCalledWith(false);
  });

  it('starts over with the next person, and drops a comparison still under way', async () => {
    const { watch, check, presence } = setup(null);
    let answer: (result: SettingsCheck) => void = () => undefined;
    check.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    watch.seen(reply('one', true));
    watch.seen(reply('two'));
    await jest.advanceTimersByTimeAsync(MINUTE);
    watch.reset();
    answer({ settings: 'two', differs: true });
    await jest.advanceTimersByTimeAsync(0);
    expect(presence.reset).toHaveBeenCalled();
    expect(presence.seen).not.toHaveBeenCalled();
    watch.seen(reply('three', true));
    watch.seen(reply('three'));
    await jest.advanceTimersByTimeAsync(MINUTE * 10);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('compares again after the app itself loaded newer settings', async () => {
    const { watch, check } = setup({ settings: 'two', differs: false });
    watch.seen(reply('one', true));
    watch.seen(reply('two', true));
    watch.seen(reply('two'));
    await jest.advanceTimersByTimeAsync(MINUTE);
    expect(check).toHaveBeenCalledTimes(1);
  });
});
