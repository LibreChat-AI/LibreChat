import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { bindHostWait, readRunHostSettings } from './settings';

const folder = mkdtempSync(join(tmpdir(), 'run-host-'));
const tokenFile = join(folder, 'token');
const [next, old] = ['next-token-', 'old-token-'].map((name) => name.repeat(4));
const host = {
  url: 'http://runs:3081',
  webUrl: 'http://web:3080',
  tokenFile,
  queueTimeoutMs: 5000,
  tokenTimeoutMs: 6000,
  ticketGraceMs: 7000,
  programPingMs: 15000,
  programIdleMs: 45000,
  chargeAwayMs: 8000,
  chargeFailedMs: 9000,
  startWithinMinutes: 60,
};

const env = { AGENT_SIGNING_KEY: 'signing-key-'.repeat(4), JWT_SECRET: 'login-key-'.repeat(4) };
const read = (
  agents: Parameters<typeof readRunHostSettings>[0],
  sharedStreams: boolean,
  changed: Record<string, string | undefined> = {},
) => readRunHostSettings(agents, sharedStreams, { ...env, ...changed });

afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe('bindHostWait', () => {
  it.each([
    ['the setting', { host }, 60],
    ['nothing where runs execute in the web process', {}, 0],
  ])('answers %s', async (_name, agents, minutes) => {
    const getAppConfig = jest.fn(async () => ({ endpoints: { agents } }) as never);
    await expect(bindHostWait(getAppConfig)()).resolves.toBe(minutes);
    expect(getAppConfig).toHaveBeenCalledWith({ baseOnly: true });
  });
});

describe('readRunHostSettings', () => {
  it('changes nothing for a deployment that sets no host', () => {
    expect(read(undefined, false)).toBeUndefined();
    expect(read({}, false)).toBeUndefined();
  });

  it('accepts every line of the token file and sends the first', () => {
    writeFileSync(tokenFile, `${next}\r\n${old}\n\n`);
    expect(read({ host }, true)).toEqual({
      tokens: [next, old],
      host: { url: 'http://runs:3081', token: next },
      web: { url: 'http://web:3080', token: next },
      queueTimeoutMs: 5000,
      tokenTimeoutMs: 6000,
      ticketGraceMs: 7000,
      programPingMs: 15000,
      programIdleMs: 45000,
      chargeAwayMs: 8000,
      chargeFailedMs: 9000,
    });
  });

  it('takes the tokens from the environment without a token file', () => {
    const absent = { host: { ...host, tokenFile: join(folder, 'absent') } };
    expect(read(absent, true, { AGENT_HOST_TOKEN: `${next}\n${old}\n` })?.tokens).toEqual([
      next,
      old,
    ]);
    expect(() => read(absent, true, { AGENT_HOST_TOKEN: 'short' })).toThrow('at least 32');
    expect(() => read(absent, true, { AGENT_HOST_TOKEN: ' ' })).toThrow('ENOENT');
  });

  it('refuses a setup in which the web process could not follow a run', () => {
    writeFileSync(tokenFile, next);
    expect(() => read({ host }, false)).toThrow('USE_REDIS_STREAMS');
    expect(() => read({ host, checkpointer: { type: 'memory' } }, true)).toThrow(
      'in-memory checkpointer',
    );
    writeFileSync(tokenFile, '\n');
    expect(() => read({ host }, true)).toThrow('holds no token');
  });

  it('refuses to end the connection of a program before the next sign of it is due', () => {
    writeFileSync(tokenFile, next);
    expect(() => read({ host: { ...host, programIdleMs: 20000 } }, true)).toThrow('programIdleMs');
  });

  it('refuses a token that the other process would not accept', () => {
    writeFileSync(tokenFile, `${next}\nshort`);
    expect(() => read({ host }, true)).toThrow('at least 32 characters');
    writeFileSync(tokenFile, `${next} ${old}`);
    expect(() => read({ host }, true)).toThrow('visible ASCII');
  });

  it.each<[string, Record<string, string | undefined>, string]>([
    ['no signing key', { AGENT_SIGNING_KEY: ' ' }, 'needs AGENT_SIGNING_KEY'],
    ['a short signing key', { AGENT_SIGNING_KEY: 'short' }, 'at least 32 characters'],
    ['the login key as its signing key', { AGENT_SIGNING_KEY: env.JWT_SECRET }, 'must differ'],
  ])('refuses %s', (_name, changed, message) => {
    writeFileSync(tokenFile, next);
    expect(() => read({ host }, true, changed)).toThrow(message);
    expect(read(undefined, true, changed)).toBeUndefined();
  });
});
