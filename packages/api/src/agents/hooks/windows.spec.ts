import childProcess, { ChildProcess } from 'node:child_process';
import { createReaper } from './reaper';

const job = BigInt(100);
const root = BigInt(101);
const mockKernel = {
  CreateJobObjectW: () => job,
  SetInformationJobObject: jest.fn(),
  OpenProcess: () => root,
  AssignProcessToJobObject: jest.fn(),
  CloseHandle: jest.fn(),
};

jest.mock('koffi', () => ({
  load: () => ({
    func: (_callingConvention: string, name: keyof typeof mockKernel) => mockKernel[name],
  }),
}));

describe('Windows hook cleanup', () => {
  const platform = process.platform;
  beforeEach(() => {
    jest.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    jest.spyOn(childProcess, 'spawn').mockReturnValue(new ChildProcess());
    mockKernel.CloseHandle.mockClear();
    mockKernel.SetInformationJobObject.mockReturnValue(1);
    mockKernel.AssignProcessToJobObject.mockReturnValue(1);
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('forces surviving descendants after PowerShell exits during the grace period', () => {
    const child = Object.assign(new ChildProcess(), { pid: 4321 });
    const reaper = createReaper(child, 250);
    reaper.reap();
    Object.assign(child, { exitCode: 0 });
    reaper.sweep();
    reaper.sweep();

    jest.advanceTimersByTime(249);
    expect(mockKernel.CloseHandle).not.toHaveBeenCalledWith(job);
    jest.advanceTimersByTime(1);
    expect(mockKernel.CloseHandle).toHaveBeenCalledWith(job);
    expect(mockKernel.AssignProcessToJobObject).toHaveBeenCalledWith(job, root);
    const [, info, limits] = mockKernel.SetInformationJobObject.mock.calls[0];
    expect(info).toBe(9);
    expect(limits.readUInt32LE(16)).toBe(0x2000);
    expect(childProcess.spawn).not.toHaveBeenCalledWith(
      'taskkill',
      expect.arrayContaining(['/f']),
      expect.anything(),
    );
  });

  test('a normal exit releases background workers without signalling an exited PID', () => {
    const child = Object.assign(new ChildProcess(), { pid: 4321 });
    const reaper = createReaper(child, 250);
    Object.assign(child, { exitCode: 0 });
    reaper.sweep();
    reaper.sweep();
    reaper.reap();
    expect(mockKernel.CloseHandle).toHaveBeenCalledWith(job);
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });

  test('failed assignment releases both handles and prevents launch', () => {
    mockKernel.AssignProcessToJobObject.mockReturnValue(0);
    const child = Object.assign(new ChildProcess(), { pid: 4321 });
    expect(() => createReaper(child, 250)).toThrow('Could not assign');
    expect(mockKernel.CloseHandle).toHaveBeenCalledWith(root);
    expect(mockKernel.CloseHandle).toHaveBeenCalledWith(job);
  });
});
