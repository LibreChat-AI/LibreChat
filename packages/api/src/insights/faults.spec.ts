import { toolFaults } from 'librechat-data-provider';
import { readFault } from './faults';

const command = (stderr: string, stdout = '') =>
  `stdout:\n${stdout}\nstderr:\n${stderr}\n[exit code: 1]`;

describe('the kind of error that ended a call', () => {
  it.each([
    ['Error: Unauthorized', 'auth'],
    ['MCP transport rejected authentication (HTTP 401)', 'auth'],
    ['Request failed with status code 403', 'denied'],
    ['EACCES: permission denied, open "/data/a"', 'denied'],
    ['429 Too Many Requests', 'rate'],
    ['connect ECONNREFUSED 127.0.0.1:8080', 'network'],
    ['MCP error -32602: Invalid arguments for tool find', 'input'],
    ['ENOSPC: no space left on device', 'space'],
    ['The file is being used by another process', 'busy'],
    ['No such ticket', 'other'],
    ['Line 403 of 429 is too long', 'other'],
    ['', 'other'],
  ])('reads "%s" as %s', (text, fault) => {
    expect(readFault('failed', text)).toBe(fault);
  });

  it('reads the text parts of an answer', () => {
    const parts = [{ type: 'image' }, { type: 'text', text: 'Rate limit exceeded' }];
    expect(readFault('failed', parts)).toBe('rate');
    expect(readFault('failed', { message: 'Rate limit exceeded' })).toBe('other');
    expect(readFault('failed', undefined)).toBe('other');
  });

  it('reads a command by the end of its error text, not by its output', () => {
    const busy = "rm: cannot remove 'build': Device or resource busy";
    expect(readFault('exit', command(busy))).toBe('busy');
    expect(readFault('exit', command('permission denied\n'.repeat(60) + busy))).toBe('busy');
    expect(readFault('exit', command('', busy))).toBe('other');
    expect(readFault('exit', command('grep: invalid argument'))).toBe('other');
    expect(readFault('exit', 'stdout:\nEBUSY\n[exit code: 1]')).toBe('other');
  });

  it('gives no kind to a call that ended in another way', () => {
    for (const cause of ['timeout', 'empty', 'unstarted', undefined] as const) {
      expect(readFault(cause, 'Unauthorized')).toBeUndefined();
    }
  });

  it('never gives a part of the text back', () => {
    for (const text of ['secret-ticket failed', 'Forbidden for ann@example.com', '/home/ann/x']) {
      expect(toolFaults).toContain(readFault('failed', text));
    }
  });
});
