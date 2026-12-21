import childProcess, { ChildProcess } from 'node:child_process';
import { createReaper } from './reaper';

describe('Windows hook cleanup', () => {
  const platform = process.platform;
  beforeEach(() => {
    jest.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    jest.spyOn(childProcess, 'spawn').mockReturnValue(new ChildProcess());
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('exit and close cannot cancel the force deadline or retarget a recycled PID', () => {
    const child = Object.assign(new ChildProcess(), { pid: 4321 });
    const kill = jest.spyOn(child, 'kill').mockReturnValue(false);
    const reaper = createReaper(child, 250);
    reaper.reap();
    Object.assign(child, { exitCode: 0 });
    reaper.sweep();
    reaper.sweep();

    jest.advanceTimersByTime(249);
    expect(kill).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    expect(childProcess.spawn).not.toHaveBeenCalledWith(
      'taskkill',
      expect.arrayContaining(['/f']),
      expect.anything(),
    );
  });

  test('falls back to the shell handle when taskkill is unavailable', () => {
    const child = Object.assign(new ChildProcess(), { pid: 4321 });
    const kill = jest.spyOn(child, 'kill').mockReturnValue(true);
    const task = new ChildProcess();
    jest.spyOn(childProcess, 'spawn').mockReturnValue(task);
    createReaper(child, 250).reap();
    task.emit('error', new Error('taskkill unavailable'));
    expect(kill).toHaveBeenCalled();
    jest.advanceTimersByTime(250);
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });
});
