import {
  needsAllowHttp,
  isCodeWorkerShell,
  createComputerSetupCommand,
  createCodeWorkerSetupCommand,
} from './worker';

const pairing = {
  endpoint: 'https://code.example.com/v1',
  code: "one-time'code",
  workerId: "worker'one",
  expiresAt: '2026-09-04T15:00:00.000Z',
};

describe('createCodeWorkerSetupCommand', () => {
  it('creates a POSIX and WSL2 command for the native default workspace', () => {
    expect(
      createCodeWorkerSetupCommand(pairing, 'posix', {
        allowWorkspaceWrites: true,
        allowWorkspaceCommands: true,
      }),
    ).toBe(
      "librechat-code pair 'https://code.example.com/v1' 'one-time'\\''code' --worker-id 'worker'\\''one'\n" +
        "LIBRECHAT_CODE_WORKER_ID='worker'\\''one' librechat-code run --default-workspace --allow-workspace-writes --allow-workspace-commands",
    );
  });

  it('creates a PowerShell command without POSIX quoting', () => {
    expect(
      createCodeWorkerSetupCommand(pairing, 'powershell', {
        allowWorkspaceWrites: true,
        allowWorkspaceCommands: true,
      }),
    ).toBe(
      "librechat-code pair 'https://code.example.com/v1' 'one-time''code' --worker-id 'worker''one'\n" +
        "$env:LIBRECHAT_CODE_WORKER_ID = 'worker''one'\n" +
        'librechat-code run --default-workspace --allow-workspace-writes --allow-workspace-commands',
    );
  });

  it('defaults to a read-only default workspace command', () => {
    expect(createCodeWorkerSetupCommand(pairing, 'posix')).toContain(
      'librechat-code run --default-workspace',
    );
    expect(createCodeWorkerSetupCommand(pairing, 'posix')).not.toContain(
      '--allow-workspace-writes',
    );
    expect(createCodeWorkerSetupCommand(pairing, 'posix')).not.toContain(
      '--allow-workspace-commands',
    );
  });

  it('validates shell values at runtime', () => {
    expect(isCodeWorkerShell('posix')).toBe(true);
    expect(isCodeWorkerShell('powershell')).toBe(true);
    expect(isCodeWorkerShell('cmd')).toBe(false);
  });

  it.each([
    ['https://code.example.com/v1', false],
    ['http://192.168.1.20:3112/v1', true],
    ['http://code.lan/v1', true],
    ['http://localhost:3112/v1', false],
    ['http://127.0.0.1:3112/v1', false],
    ['http://[::1]:3112/v1', false],
    ['HTTP://CODE.LAN/v1', true],
    ['http://localhost.example.com/v1', true],
    ['nonsense', false],
  ])('allows http as the last word of the pair command for %s: %s', (endpoint, expected) => {
    expect(needsAllowHttp(endpoint)).toBe(expected);
    for (const shell of ['posix', 'powershell'] as const) {
      const command = createCodeWorkerSetupCommand({ ...pairing, endpoint }, shell);
      const words = command.split('\n')[0].split(' ');
      expect(words.indexOf('--allow-http')).toBe(expected ? words.length - 1 : -1);
    }
  });
});

it.each([
  ['https://chat.example.com:8443/team', 'https://chat.example.com:8443/team'],
  ['https://chat.example.com/team(blue)', "'https://chat.example.com/team(blue)'"],
  ["https://chat.example.com/a'$(id)", "'https://chat.example.com/a'\\''$(id)'"],
])('passes the address %s to setup as one argument', (instance, argument) => {
  expect(createComputerSetupCommand(instance)).toBe(
    `npm install -g @librechat/code\nlc-code setup ${argument}`,
  );
});
