import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readRunHostSettings } from './settings';

const folder = mkdtempSync(join(tmpdir(), 'run-host-'));
const tokenFile = join(folder, 'token');
const [next, old] = ['next-token-', 'old-token-'].map((name) => name.repeat(4));
const host = {
  url: 'http://runs:3081',
  webUrl: 'http://web:3080',
  tokenFile,
  queueTimeoutMs: 5000,
};

afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe('readRunHostSettings', () => {
  it('changes nothing for a deployment that sets no host', () => {
    expect(readRunHostSettings(undefined, false)).toBeUndefined();
    expect(readRunHostSettings({}, false)).toBeUndefined();
  });

  it('accepts every line of the token file and sends the first', () => {
    writeFileSync(tokenFile, `${next}\r\n${old}\n\n`);
    expect(readRunHostSettings({ host }, true)).toEqual({
      tokens: [next, old],
      host: { url: 'http://runs:3081', token: next },
      web: { url: 'http://web:3080', token: next },
      queueTimeoutMs: 5000,
    });
  });

  it('refuses a setup in which the web process could not follow a run', () => {
    writeFileSync(tokenFile, next);
    expect(() => readRunHostSettings({ host }, false)).toThrow('USE_REDIS_STREAMS');
    expect(() => readRunHostSettings({ host, checkpointer: { type: 'memory' } }, true)).toThrow(
      'in-memory checkpointer',
    );
    writeFileSync(tokenFile, '\n');
    expect(() => readRunHostSettings({ host }, true)).toThrow('holds no token');
  });

  it('refuses a token that the other process would not accept', () => {
    writeFileSync(tokenFile, `${next}\nshort`);
    expect(() => readRunHostSettings({ host }, true)).toThrow('at least 32 characters');
    writeFileSync(tokenFile, `${next} ${old}`);
    expect(() => readRunHostSettings({ host }, true)).toThrow('visible ASCII');
  });
});
