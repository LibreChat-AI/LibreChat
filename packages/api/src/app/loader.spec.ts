import fs from 'fs';
import os from 'os';
import path from 'path';
import { inspect } from 'util';
import { logger } from '@librechat/data-schemas';
import { setPiiRegexProgramSizer } from 'librechat-data-provider';
import type { TCustomConfig } from 'librechat-data-provider';
import { createCustomConfigLoader, ConfigReloadError, hashCustomConfig } from './loader';
import { registerShutdownTask, __resetShutdownStateForTests } from './shutdown';
import { loadYaml } from '~/utils/yaml';

const fixture = (name: string) => path.join(__dirname, '__fixtures__', 'theme', `${name}.yaml`);

const raw = (name: string) => loadYaml(fixture(name)) as TCustomConfig;

const createLoader = () =>
  createCustomConfigLoader({
    loadLocal: loadYaml,
    defaultConfigPath: fixture('valid'),
    redactConfig: (config: TCustomConfig) => config,
  });

const warnings = (spy: jest.SpyInstance): string =>
  spy.mock.calls.map(([message]) => String(message)).join('\n');

it('normalizes explicit management bindings and SearXNG engines without adding defaults @scenario:yaml-serves-normalized-explicit-values', async () => {
  const client = {
    clientId: ' billing ',
    subject: ' machine ',
    tenantId: ' tenant ',
    userId: ' 507F1F77BCF86CD799439011 ',
  };
  const input = {
    version: '1.0',
    endpoints: {
      agents: {
        managementApi: {
          auth: { oidc: { enabled: false, requiredScopes: [' billing.read '] }, clients: [client] },
        },
      },
    },
    webSearch: { searxngSearchOptions: { engines: [' google ', ' bing'] } },
  };
  const config = await createCustomConfigLoader({
    defaultConfigPath: 'librechat.yaml',
    loadLocal: () => input,
  })(false, { mode: 'reload' });
  expect(config).toEqual({
    version: '1.0',
    endpoints: {
      agents: {
        managementApi: {
          auth: {
            oidc: { enabled: false, requiredScopes: ['billing.read'] },
            clients: [
              {
                clientId: 'billing',
                subject: 'machine',
                tenantId: 'tenant',
                userId: '507f1f77bcf86cd799439011',
              },
            ],
          },
        },
      },
    },
    webSearch: { searxngSearchOptions: { engines: 'google,bing' } },
  });
  expect(client.clientId).toBe(' billing ');
});

describe('explicit configuration transforms', () => {
  const github = {
    appId: '${APP_ID}',
    privateKey: '${APP_KEY}',
    webhookSecret: '${WEBHOOK}',
    clientId: '${CLIENT_ID}',
    clientSecret: '${CLIENT_SECRET}',
    host: 'github.com',
  };
  const oauth = { clientId: '${CLIENT_ID}', clientSecret: '${CLIENT_SECRET}', scope: 'repo' };
  const pad = (fields: Record<string, string>) =>
    Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, ` ${value} `]));
  const environment = {
    id: 'managed',
    name: 'Managed',
    default: true,
    type: 'managed',
    baseURL: 'https://code.example.com/v1',
  };
  it.each([
    [{ interface: { theme: ' librechat ' } }, { interface: { theme: 'librechat' } }],
    [
      { interface: { theme: { version: 1, name: ' acme ', modes: {} } } },
      { interface: { theme: { version: 1, name: 'acme', modes: {} } } },
    ],
    [
      { interface: { schedules: { projectId: ' project ' } } },
      { interface: { schedules: { projectId: 'project' } } },
    ],
    [
      { mcpAppSandbox: { url: ' https://sandbox.example.com ' } },
      { mcpAppSandbox: { url: 'https://sandbox.example.com' } },
    ],
    [
      { endpoints: { agents: { events: { github: pad(github) } } } },
      { endpoints: { agents: { events: { github } } } },
    ],
    [
      {
        endpoints: {
          agents: {
            pullRequests: {
              host: ' github.com ',
              token: ' ${TOKEN} ',
              oauth: pad(oauth),
              allowedRepositories: [' acme/project '],
            },
          },
        },
      },
      {
        endpoints: {
          agents: {
            pullRequests: {
              host: 'github.com',
              token: '${TOKEN}',
              oauth,
              allowedRepositories: ['acme/project'],
            },
          },
        },
      },
    ],
    [
      {
        endpoints: {
          agents: {
            statefulCodeSessions: {
              allowedEnvironments: ['user'],
              environments: [{ ...environment, baseURL: ` ${environment.baseURL} ` }],
            },
          },
        },
      },
      {
        endpoints: {
          agents: {
            statefulCodeSessions: { allowedEnvironments: ['user'], environments: [environment] },
          },
        },
      },
    ],
  ])(
    'returns the normalized explicit fields for %j @scenario:yaml-serves-normalized-explicit-values',
    async (input, expected) => {
      const load = createCustomConfigLoader({
        defaultConfigPath: 'librechat.yaml',
        loadLocal: () => ({ version: '1.0', ...input }),
      });
      await expect(load(false, { mode: 'reload' })).resolves.toEqual({
        version: '1.0',
        ...expected,
      });
    },
  );
});

it('keeps MCP environment references and skill root paths for their runtime parsers @scenario:yaml-serves-normalized-explicit-values', async () => {
  const input = {
    version: '1.0',
    mcpServers: { tools: { command: 'tools', args: [], env: { TOOL_PATH: '${PATH}' } } },
    skillSync: {
      github: {
        sources: [
          {
            id: 'docs',
            owner: 'example',
            repo: 'skills',
            paths: ['.'],
            credentialKey: 'skills',
          },
        ],
      },
    },
  };
  const load = createCustomConfigLoader({
    defaultConfigPath: 'librechat.yaml',
    loadLocal: () => input,
  });
  await expect(load(false, { mode: 'reload' })).resolves.toEqual(input);
});

describe('createCustomConfigLoader interface.theme', () => {
  const originalConfigPath = process.env.CONFIG_PATH;
  let warn: jest.SpyInstance;
  let exit: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(logger, 'warn');
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    jest.spyOn(logger, 'info').mockImplementation(() => logger);
    exit = jest.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code})`);
    });
  });

  afterEach(() => {
    __resetShutdownStateForTests();
    jest.restoreAllMocks();
    if (originalConfigPath === undefined) {
      delete process.env.CONFIG_PATH;
    } else {
      process.env.CONFIG_PATH = originalConfigPath;
    }
  });

  const load = async (name: string, mode: 'startup' | 'reload' = 'startup') => {
    process.env.CONFIG_PATH = fixture(name);
    return createLoader()(false, { mode });
  };

  it('returns a valid theme exactly as written, without warnings', async () => {
    const config = await load('valid');

    expect(config?.interface?.theme).toEqual(raw('valid').interface?.theme);
    expect(config?.interface?.modelSelect).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('keeps a theme naming a color token this version does not know, without that token', async () => {
    const config = await load('unknown-token');

    expect(exit).not.toHaveBeenCalled();
    expect(config?.interface?.theme).toEqual({
      version: 1,
      name: 'acme',
      modes: { light: { colors: { 'rgb-surface-primary': '240 244 255' } } },
    });
    expect(config?.interface?.modelSelect).toBe(true);
    expect(config?.cache).toBe(true);
    expect(warnings(warn)).toContain(
      'interface.theme.modes.light.colors.rgb-surfce-secondary: Unknown light color token ignored: rgb-surfce-secondary',
    );
    expect(warnings(warn)).toContain(
      'interface.theme.modes.light.colors.surface-tertiary: Unknown light color token ignored: surface-tertiary',
    );
    expect(warnings(warn)).not.toContain('the default theme applies instead');
  });

  it('still drops a theme whose unknown color token has an invalid value or name', async () => {
    const config = await load('unknown-token-invalid');

    expect(exit).not.toHaveBeenCalled();
    expect(config?.interface).not.toHaveProperty('theme');
    expect(config?.interface?.modelSelect).toBe(true);
    const logged = warnings(warn);
    expect(logged).toContain(
      'interface.theme.modes.light.colors.rgb-future-role: Invalid RGB value for rgb-future-role: red',
    );
    expect(logged).toContain(
      'interface.theme.modes.dark.colors.Surface Tertiary: Unknown color token: Surface Tertiary',
    );
    expect(logged).toContain('the default theme applies instead');
  });

  it('reports every bad value with its path and drops the theme', async () => {
    const config = await load('bad-value');

    expect(exit).not.toHaveBeenCalled();
    expect(config?.interface).not.toHaveProperty('theme');
    const logged = warnings(warn);
    expect(logged).toContain(
      'interface.theme.modes.dark.colors.rgb-surface-primary: Invalid RGB value for rgb-surface-primary: 300 16 32',
    );
    expect(logged).toContain(
      'interface.theme.modes.dark.appearance.controlRadius: Invalid appearance value for controlRadius: 4 pixels',
    );
  });

  it('drops a theme that is neither a name nor a definition', async () => {
    const config = await load('malformed');

    expect(exit).not.toHaveBeenCalled();
    expect(config?.interface).not.toHaveProperty('theme');
    expect(config?.interface?.modelSelect).toBe(true);
    expect(warnings(warn)).toContain(
      'interface.theme: Expected a bundled theme name or an inline theme definition',
    );
  });

  it('drops a value the client reads but the config schema rejects, citing the schema path', async () => {
    const config = await load('spacing');

    expect(exit).not.toHaveBeenCalled();
    expect(config?.interface).not.toHaveProperty('theme');
    expect(warnings(warn)).toContain('interface.theme.modes.light.colors.rgb-surface-primary:');
  });

  it('drops a bundled theme name that does not exist', async () => {
    const config = await load('unknown-name');

    expect(exit).not.toHaveBeenCalled();
    expect(config?.interface).not.toHaveProperty('theme');
    expect(config?.interface?.modelSelect).toBe(true);
    expect(warnings(warn)).toContain(
      'interface.theme: Unknown bundled theme "clickhous", expected one of: librechat, clickhouse',
    );
  });

  it('keeps a bundled theme name', async () => {
    const config = await load('bundled');

    expect(config?.interface?.theme).toBe('clickhouse');
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps a theme whose only problem is an appearance token this version ignores', async () => {
    const config = await load('unknown-appearance');

    expect(config?.interface?.theme).toEqual(raw('unknown-appearance').interface?.theme);
    expect(warnings(warn)).toContain(
      'interface.theme.modes.light.appearance.futureSpacing: Unknown light appearance token ignored: futureSpacing',
    );
    expect(warnings(warn)).not.toContain('the default theme applies instead');
  });

  it('still exits at startup when something other than the theme is invalid', async () => {
    await expect(load('unrelated-error')).rejects.toThrow('process.exit(1)');
    expect(exit).toHaveBeenCalledWith(1);
    expect(warnings(warn)).toContain('interface.theme.modes.light.colors.rgb-surfce-primary');
  });

  describe('reload mode', () => {
    it('applies the same fallback instead of rejecting the reload', async () => {
      const config = await load('bad-value', 'reload');

      expect(config?.interface).not.toHaveProperty('theme');
      expect(config?.interface?.modelSelect).toBe(true);
      expect(warnings(warn)).toContain(
        'interface.theme.modes.dark.colors.rgb-surface-primary: Invalid RGB value',
      );
    });

    it('returns a valid theme unchanged', async () => {
      const config = await load('valid', 'reload');

      expect(config?.interface?.theme).toEqual(raw('valid').interface?.theme);
      expect(warn).not.toHaveBeenCalled();
    });

    it('still rejects a reload whose other keys are invalid', async () => {
      await expect(load('unrelated-error', 'reload')).rejects.toBeInstanceOf(ConfigReloadError);
      expect(exit).not.toHaveBeenCalled();
    });
  });
});

describe('createCustomConfigLoader policy links', () => {
  const originalConfigPath = process.env.CONFIG_PATH;
  let warn: jest.SpyInstance;
  let exit: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(logger, 'warn');
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    jest.spyOn(logger, 'info').mockImplementation(() => logger);
    exit = jest.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code})`);
    });
  });

  afterEach(() => {
    __resetShutdownStateForTests();
    jest.restoreAllMocks();
    if (originalConfigPath === undefined) {
      delete process.env.CONFIG_PATH;
    } else {
      process.env.CONFIG_PATH = originalConfigPath;
    }
  });

  const load = async (name: string, mode: 'startup' | 'reload' = 'startup') => {
    process.env.CONFIG_PATH = path.join(__dirname, '__fixtures__', 'links', `${name}.yaml`);
    return createLoader()(false, { mode });
  };

  it.each(['startup', 'reload'] as const)(
    'drops a link that is not http(s), mailto:, tel: or relative and still loads on %s',
    async (mode) => {
      const config = await load('unsafe', mode);

      expect(exit).not.toHaveBeenCalled();
      expect(config?.interface).toEqual({
        modelSelect: true,
        privacyPolicy: { openNewTab: true },
        termsOfService: { modalAcceptance: true },
      });
      expect(warnings(warn)).toContain('- interface.privacyPolicy.externalUrl');
      expect(warnings(warn)).toContain('- interface.termsOfService.externalUrl');
      expect(warnings(warn)).not.toContain('javascript');
    },
  );

  it('keeps mailto: and http(s) links as written, without warnings', async () => {
    const config = await load('contact');

    expect(config?.interface).toEqual({
      privacyPolicy: { externalUrl: 'mailto:privacy@example.com' },
      termsOfService: { externalUrl: 'https://example.com/terms' },
    });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('createCustomConfigLoader retired schedule tool policy', () => {
  const originalConfigPath = process.env.CONFIG_PATH;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(logger, 'warn');
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    jest.spyOn(logger, 'info').mockImplementation(() => logger);
  });

  afterEach(() => {
    __resetShutdownStateForTests();
    jest.restoreAllMocks();
    if (originalConfigPath === undefined) {
      delete process.env.CONFIG_PATH;
    } else {
      process.env.CONFIG_PATH = originalConfigPath;
    }
  });

  it('still loads a config that carries the retired read-only list and says it no longer applies', async () => {
    process.env.CONFIG_PATH = path.join(__dirname, '__fixtures__', 'schedules', 'retired.yaml');
    const config = await createLoader()(false);

    expect(config?.interface?.schedules).toMatchObject({
      use: true,
      mcpConsent: { enabled: true },
    });
    expect(warnings(warn)).toContain('interface.schedules.mcpConsent.readOnlyPolicy');
    expect(warnings(warn)).toContain('schedule owner now chooses');
  });

  it('says nothing when the key is absent', async () => {
    process.env.CONFIG_PATH = fixture('valid');
    await createLoader()(false);

    expect(warnings(warn)).not.toContain('readOnlyPolicy');
  });

  it('names the MCP servers whose oauth is not used because they have obo', async () => {
    process.env.CONFIG_PATH = path.join(__dirname, '__fixtures__', 'mcp', 'both.yaml');
    const config = await createLoader()(false);

    expect(config?.mcpServers?.company).toMatchObject({
      obo: { scopes: 'api://company/.default' },
    });
    expect(warnings(warn)).toMatch(/also have obo: company\./);
    expect(warnings(warn)).not.toContain('personal');
  });

  it('tells an operator who limits key runs to grants that there is no MCP server to be granted', async () => {
    process.env.CONFIG_PATH = path.join(__dirname, '__fixtures__', 'remote', 'ungrantable.yaml');
    const config = await createLoader()(false);

    expect(config?.interface?.remoteAgents).toMatchObject({ use: true });
    expect(warnings(warn)).toContain('Agent API key runs cannot use MCP tools');
    expect(warnings(warn)).toContain('endpoints.agents.remoteApi.integrations.resources');
    expect(warnings(warn)).toContain('"delegated"');
  });

  // `unset` uses the remote API and leaves the mode alone: key runs are not limited there.
  it.each(['declared', 'owner', 'unset'])(
    'says nothing about key runs when the %s configuration leaves nothing ungrantable',
    async (name) => {
      process.env.CONFIG_PATH = path.join(__dirname, '__fixtures__', 'remote', `${name}.yaml`);
      await createLoader()(false);

      expect(warnings(warn)).not.toContain('Agent API key runs');
    },
  );

  it('tells an operator that A2A also needs background responses', async () => {
    process.env.CONFIG_PATH = path.join(__dirname, '__fixtures__', 'remote', 'a2a.yaml');
    const config = await createLoader()(false);

    expect(config?.endpoints?.agents?.remoteApi?.a2a).toEqual({ enabled: true });
    expect(warnings(warn)).toContain('endpoints.agents.remoteApi.background.enabled');
  });

  it('says nothing about key runs to a deployment that does not mention the remote API', async () => {
    process.env.CONFIG_PATH = fixture('valid');
    await createLoader()(false);

    expect(warnings(warn)).not.toContain('Agent API key runs');
  });
});

describe('createCustomConfigLoader remote fetch failures', () => {
  const originalConfigPath = process.env.CONFIG_PATH;

  beforeEach(() => {
    process.env.CONFIG_PATH = 'https://config.example/librechat.yaml';
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
  });

  afterEach(() => {
    __resetShutdownStateForTests();
    jest.restoreAllMocks();
    if (originalConfigPath === undefined) {
      delete process.env.CONFIG_PATH;
    } else {
      process.env.CONFIG_PATH = originalConfigPath;
    }
  });

  const loaderFor = (error: unknown) =>
    createCustomConfigLoader({
      loadLocal: loadYaml,
      defaultConfigPath: fixture('valid'),
      redactConfig: (config: TCustomConfig) => config,
      fetchRemote: async () => {
        throw error;
      },
    });

  it('fails startup when the remote config fetch times out', async () => {
    const timeout = Object.assign(new Error('timeout of 10000ms exceeded'), {
      code: 'ECONNABORTED',
    });
    await expect(loaderFor(timeout)()).rejects.toThrow(/Timed out fetching the remote config/);
  });

  it('keeps returning null for other remote fetch failures', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    await expect(loaderFor(refused)()).resolves.toBeNull();
  });

  it('does not replace the storage configuration with defaults when the second startup read fails', async () => {
    let available = true;
    const load = createCustomConfigLoader({
      defaultConfigPath: fixture('valid'),
      loadLocal: loadYaml,
      fetchRemote: async () => {
        if (!available)
          throw Object.assign(new Error('Unavailable'), { response: { status: 503 } });
        return { version: '1.3.0', fileConfig: { retainedFileCleanup: false } };
      },
    });
    await load(false, { storageSelection: true });
    available = false;
    await expect(load(true, { mode: 'startup' })).rejects.toThrow(/HTTP 503/);
  });
});

describe('createCustomConfigLoader source errors', () => {
  const originalConfigPath = process.env.CONFIG_PATH;
  const secret = 'opaque-config-credential-canary';
  const address = 'https://config.example/librechat.yaml';

  beforeEach(() => {
    process.env.CONFIG_PATH = address;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalConfigPath === undefined) delete process.env.CONFIG_PATH;
    else process.env.CONFIG_PATH = originalConfigPath;
  });

  it.each([
    [
      'a line that does not parse',
      async () => `cache: true\napiKey: '${secret}' x\nversion: 1.3.0\n`,
      `Failed to parse the YAML config from ${address}, line 2, column 43: bad indentation of a mapping entry`,
    ],
    [
      'a reason that names part of a value',
      async () => `cache: true\napiKey: *${secret}\n`,
      `Failed to parse the YAML config from ${address}, line 2, column 41: unidentified alias`,
    ],
    [
      'a reason that spans lines',
      async () => `cache: true\napiKey: !a%0A${secret} x\n`,
      `Failed to parse the YAML config from ${address}, line 2, column 47: unknown tag`,
    ],
    [
      'an HTTP error that returns the file',
      async () => {
        throw Object.assign(new Error('Request failed with status code 500'), {
          response: { status: 500, data: `apiKey: ${secret}` },
        });
      },
      `Failed to fetch the remote config file from ${address}, HTTP 500`,
    ],
  ])('says where and why without the content for %s', async (_case, fetchRemote, expected) => {
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const load = createCustomConfigLoader({
      loadLocal: loadYaml,
      defaultConfigPath: fixture('valid'),
      fetchRemote,
    });

    const failure = await load(true, { mode: 'reload' }).catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(ConfigReloadError);
    expect(failure).toMatchObject({ message: expected });
    expect(error).toHaveBeenCalledWith(expected);
    expect(inspect([failure, error.mock.calls], { depth: Infinity })).not.toContain(secret);
  });

  it.each([
    [`HTTPS://config.example/librechat.yaml?private_token=${secret}`, address],
    [`ftp://user:${secret}@config.example/librechat.yaml`, 'ftp://config.example/librechat.yaml'],
    [`config.example/librechat.yaml?token=${secret}`, 'the CONFIG_PATH value'],
    [`config.example/librechat.yaml#private_token=${secret}`, 'the CONFIG_PATH value'],
    [`/srv/librechat.yaml#private_token=${secret}`, 'the CONFIG_PATH value'],
    [`user:${secret}@config.example/librechat.yaml`, 'the CONFIG_PATH value'],
    [`//user:${secret}@config.example/librechat.yaml`, 'the CONFIG_PATH value'],
    [`u:${secret}@config.example/librechat.yaml`, 'the CONFIG_PATH value'],
    [`${secret}@config.example/librechat.yaml`, 'the CONFIG_PATH value'],
    ['/home/admin@corp/librechat.yaml', '/home/admin@corp/librechat.yaml'],
    ['C:\\librechat\\librechat.yaml', 'C:\\librechat\\librechat.yaml'],
  ])('names %s safely when it is read as a file', async (configPath, name) => {
    process.env.CONFIG_PATH = configPath;
    const load = createCustomConfigLoader({
      loadLocal: () => Object.assign(new Error(`open '${configPath}'`), { code: 'ENOENT' }),
      defaultConfigPath: fixture('valid'),
    });

    const failure = await load(false, { storageSelection: true }).catch((cause: unknown) => cause);

    expect(failure).toMatchObject({
      message: `Deployment config unavailable for storage selection. Config file YAML format is invalid: ${name}, ENOENT`,
    });
    expect(inspect(failure, { depth: Infinity })).not.toContain(secret);
  });

  it.each([
    [
      'refused',
      { response: { status: 404 } },
      `Deployment config unavailable for storage selection. Failed to fetch the remote config file from ${address}, HTTP 404`,
    ],
    [
      'timed out',
      { code: 'ECONNABORTED' },
      `Timed out fetching the remote config file from ${address}`,
    ],
  ])(
    'names a remote file without its credentials when the fetch is %s',
    async (_case, fields, expected) => {
      process.env.CONFIG_PATH = `https://user:${secret}@config.example/librechat.yaml?private_token=${secret}#${secret}`;
      const load = createCustomConfigLoader({
        loadLocal: loadYaml,
        defaultConfigPath: fixture('valid'),
        fetchRemote: async (url) => {
          throw Object.assign(new Error('Request failed'), fields, { config: { url } });
        },
      });

      const failure = await load(false, { storageSelection: true }).catch(
        (cause: unknown) => cause,
      );

      expect(failure).toMatchObject({ message: expected });
      expect(inspect(failure, { depth: Infinity })).not.toContain(secret);
    },
  );

  it('names file and reason for empty configs and uncoded fetch errors without leaking content', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-loader-'));
    try {
      const emptyFile = path.join(dir, 'empty.yaml');
      fs.writeFileSync(emptyFile, '# only a comment\n', 'utf8');
      process.env.CONFIG_PATH = emptyFile;
      await expect(createLoader()(false, { storageSelection: true })).rejects.toThrow(
        `Deployment config unavailable for storage selection. Custom config file is empty or missing: ${emptyFile}`,
      );

      process.env.CONFIG_PATH = address;
      const remote = (fetchRemote: () => Promise<unknown>) =>
        createCustomConfigLoader({
          loadLocal: loadYaml,
          defaultConfigPath: fixture('valid'),
          fetchRemote,
        });
      await expect(
        remote(async () => '# empty\n')(false, { storageSelection: true }),
      ).rejects.toThrow(
        `Deployment config unavailable for storage selection. Remote config file is empty: ${address}`,
      );
      await expect(remote(async () => '# empty\n')(false)).rejects.toThrow(
        `Remote config file is empty: ${address}`,
      );
      const uncoded = await remote(async () => {
        throw new Error(`network failure containing ${secret}`);
      })(false, { storageSelection: true }).catch((cause: unknown) => cause);
      expect(uncoded).toMatchObject({
        message: `Deployment config unavailable for storage selection. Failed to fetch the remote config file from ${address}`,
      });
      expect(inspect(uncoded, { depth: Infinity })).not.toContain(secret);

      const craftedFile = path.join(dir, 'crafted.yaml');
      fs.writeFileSync(
        craftedFile,
        `reason: oops\ncode: ${secret}\nresponse:\n  status: ${secret}\n`,
        'utf8',
      );
      process.env.CONFIG_PATH = craftedFile;
      const craftedErr = await createLoader()(false, { storageSelection: true }).catch(
        (cause: unknown) => cause,
      );
      expect(craftedErr).toBeInstanceOf(ConfigReloadError);
      expect(inspect(craftedErr, { depth: Infinity })).not.toContain(secret);

      const badFile = path.join(dir, 'broken.yaml');
      fs.writeFileSync(badFile, `version: 1.3.0\napiKey: '${secret}' broken\n`, 'utf8');
      process.env.CONFIG_PATH = badFile;
      const storageErr = await createLoader()(false, { storageSelection: true }).catch(
        (c: unknown) => c,
      );
      expect(storageErr).toMatchObject({
        message: `Deployment config unavailable for storage selection. Config file YAML format is invalid: ${badFile}, line 2, column 43: bad indentation of a mapping entry`,
      });
      expect(inspect(storageErr, { depth: Infinity })).not.toContain(secret);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs registered shutdown tasks before exiting on invalid startup configuration', async () => {
    __resetShutdownStateForTests();
    const order: string[] = [];
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      order.push(`exit:${code}`);
      throw new Error(`process.exit(${code})`);
    }) as never);
    registerShutdownTask('cleanup-before-exit', async () => {
      await new Promise((resolve) => setImmediate(resolve));
      order.push('shutdown-task');
    });
    process.env.CONFIG_PATH = '/virtual/invalid.yaml';
    const load = createCustomConfigLoader({
      loadLocal: () => ({ version: '1.3.0', unknownKey: true }),
      defaultConfigPath: '/virtual/invalid.yaml',
    });
    try {
      await expect(load(false)).rejects.toThrow('process.exit(1)');
      expect(order).toEqual(['shutdown-task', 'exit:1']);
      expect(errorSpy).toHaveBeenCalledWith(
        'Exiting due to invalid configuration. Set CONFIG_BYPASS_VALIDATION=true to bypass this check.',
      );
    } finally {
      __resetShutdownStateForTests();
    }
  });
});

describe('createCustomConfigLoader onLoad', () => {
  const originalConfigPath = process.env.CONFIG_PATH;

  beforeEach(() => {
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    jest.spyOn(logger, 'info').mockImplementation(() => logger);
  });

  afterEach(() => {
    __resetShutdownStateForTests();
    jest.restoreAllMocks();
    if (originalConfigPath === undefined) {
      delete process.env.CONFIG_PATH;
    } else {
      process.env.CONFIG_PATH = originalConfigPath;
    }
  });

  /** The loader parses a string source as YAML, so comments and layout reach the digest input. */
  const createTextLoader = (text: string, onLoad: jest.Mock) => {
    process.env.CONFIG_PATH = '/virtual/librechat.yaml';
    return createCustomConfigLoader({
      loadLocal: () => text,
      defaultConfigPath: '/virtual/librechat.yaml',
      redactConfig: (value: TCustomConfig) => value,
      onLoad,
    });
  };

  const loadText = async (text: string) => {
    const onLoad = jest.fn();
    const config = await createTextLoader(text, onLoad)(false);
    return { config, onLoad };
  };

  const digestOf = async (text: string): Promise<string> => {
    const { onLoad } = await loadText(text);
    expect(onLoad).toHaveBeenCalledTimes(1);
    return onLoad.mock.calls[0][0].digest;
  };

  it('hands the loaded config and a short digest to onLoad', async () => {
    const { config, onLoad } = await loadText(
      'version: 1.3.18\ntelemetry:\n  stackTraceLimit: 40\n',
    );

    expect(config?.telemetry?.stackTraceLimit).toBe(40);
    expect(onLoad).toHaveBeenCalledWith({
      config,
      digest: expect.stringMatching(/^[0-9a-f]{12}$/),
    });
  });

  it('keeps the digest across comments, layout and key order, and moves it on a value change', async () => {
    const base = await digestOf('version: 1.3.18\ncache: true\ninterface:\n  modelSelect: true\n');
    const reordered = await digestOf(
      '# comment\ninterface: { modelSelect: true }\n\ncache: true\nversion: 1.3.18\n',
    );
    const changed = await digestOf(
      'version: 1.3.18\ncache: false\ninterface:\n  modelSelect: true\n',
    );

    expect(reordered).toBe(base);
    expect(changed).not.toBe(base);
  });

  it('hashes the file as written, not the modelSpecs the schema fills in', async () => {
    const text =
      'version: 1.3.18\nmodelSpecs:\n  list:\n    - name: spec\n      label: Spec\n' +
      '      preset:\n        endpoint: openAI\n        model: gpt-4o\n';
    const { config, onLoad } = await loadText(text);

    expect(config?.modelSpecs).toBeDefined();
    expect(onLoad.mock.calls[0][0].digest).toBe(
      hashCustomConfig({
        version: '1.3.18',
        modelSpecs: {
          list: [{ name: 'spec', label: 'Spec', preset: { endpoint: 'openAI', model: 'gpt-4o' } }],
        },
      }),
    );
  });

  it('does not call onLoad when a reload is rejected', async () => {
    const onLoad = jest.fn();
    const load = createTextLoader('version: 1.3.18\nnotAKey: true\n', onLoad);

    await expect(load(false, { mode: 'reload' })).rejects.toBeInstanceOf(ConfigReloadError);
    expect(onLoad).not.toHaveBeenCalled();
  });
});

describe('createCustomConfigLoader safe success logging', () => {
  const originalConfigPath = process.env.CONFIG_PATH;
  const secret = 'opaque-config-credential-canary';
  const text = `
version: 1.3.19
endpoints:
  custom:
    - name: Gateway
      apiKey: ${secret}-provider
      baseURL: https://provider.example/v1
      headers:
        X-Custom-Credential: ${secret}-header
      models:
        default: [permitted]
        fetch: false
mcpServers:
  local:
    command: node
    args: [server.js, --api-token, ${secret}-argument]
    env:
      CUSTOM_CREDENTIAL: ${secret}-environment
`;

  beforeEach(() => {
    process.env.CONFIG_PATH = '/virtual/librechat.yaml';
    jest.spyOn(logger, 'info').mockImplementation(() => logger);
    jest.spyOn(logger, 'debug').mockImplementation(() => logger);
    jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalConfigPath === undefined) delete process.env.CONFIG_PATH;
    else process.env.CONFIG_PATH = originalConfigPath;
  });

  it.each(['startup', 'reload'] as const)(
    'logs only the digest on %s without changing runtime secrets',
    async (mode) => {
      const onLoad = jest.fn();
      const redactConfig = jest.fn((value: TCustomConfig) => value);
      const load = createCustomConfigLoader({
        defaultConfigPath: '/virtual/librechat.yaml',
        loadLocal: () => text,
        redactConfig,
        onLoad,
      });

      const config = await load(true, { mode });

      expect(config?.endpoints?.custom?.[0]).toMatchObject({
        apiKey: `${secret}-provider`,
        headers: { 'X-Custom-Credential': `${secret}-header` },
      });
      expect(config?.mcpServers?.local).toMatchObject({
        args: ['server.js', '--api-token', `${secret}-argument`],
        env: { CUSTOM_CREDENTIAL: `${secret}-environment` },
      });
      expect(onLoad).toHaveBeenCalledWith({
        config,
        digest: expect.stringMatching(/^[a-f0-9]{12}$/),
      });
      expect(logger.info).toHaveBeenCalledTimes(1);
      expect(logger.info).toHaveBeenCalledWith(
        `Custom config file loaded (digest: ${onLoad.mock.calls[0][0].digest})`,
      );
      expect(logger.debug).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
      expect(redactConfig).not.toHaveBeenCalled();
      const logs = [logger.info, logger.debug, logger.warn, logger.error].map(
        (log) => jest.mocked(log).mock.calls,
      );
      expect(JSON.stringify(logs)).not.toContain(secret);
    },
  );

  it('keeps explicit quiet loading silent', async () => {
    const load = createCustomConfigLoader({
      defaultConfigPath: '/virtual/librechat.yaml',
      loadLocal: () => text,
    });

    await load(false);

    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.debug).not.toHaveBeenCalled();
  });
});

describe('hashCustomConfig', () => {
  it('ignores key order and keeps array order', () => {
    expect(hashCustomConfig({ a: 1, b: { c: 2, d: [1, 2] } })).toBe(
      hashCustomConfig({ b: { d: [1, 2], c: 2 }, a: 1 }),
    );
    expect(hashCustomConfig({ b: { d: [2, 1], c: 2 }, a: 1 })).not.toBe(
      hashCustomConfig({ a: 1, b: { c: 2, d: [1, 2] } }),
    );
  });
});

describe('createCustomConfigLoader filters', () => {
  const originalConfigPath = process.env.CONFIG_PATH;

  afterEach(() => {
    __resetShutdownStateForTests();
    jest.restoreAllMocks();
    if (originalConfigPath === undefined) {
      delete process.env.CONFIG_PATH;
    } else {
      process.env.CONFIG_PATH = originalConfigPath;
    }
  });

  /** The CLI scripts load config without the server's startup wiring. */
  it('sizes custom PII patterns itself, so a process that registered nothing still loads them', async () => {
    jest.spyOn(logger, 'info').mockImplementation(() => logger);
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const exit = jest.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code})`);
    });
    setPiiRegexProgramSizer(() => null);
    process.env.CONFIG_PATH = path.join(__dirname, '__fixtures__', 'filters', 'custom-pii.yaml');

    const config = await createLoader()(false);

    expect(config?.filters?.messages?.pii?.customPatterns).toEqual([
      { id: 'org', label: 'Organization id', regex: 'ORG-[A-Z0-9]+' },
    ]);
    expect(exit).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});

it('rejects an unsupported output policy even when startup validation is bypassed', async () => {
  const env = process.env.CONFIG_BYPASS_VALIDATION;
  const configPath = process.env.CONFIG_PATH;
  process.env.CONFIG_BYPASS_VALIDATION = 'true';
  delete process.env.CONFIG_PATH;
  try {
    const load = createCustomConfigLoader({
      defaultConfigPath: fixture('valid'),
      loadLocal: () => ({ version: '1.3.5', outputProtection: { version: 2 } }),
    });
    await expect(load(false)).rejects.toThrow('Invalid configuration containing output protection');
  } finally {
    if (env === undefined) delete process.env.CONFIG_BYPASS_VALIDATION;
    else process.env.CONFIG_BYPASS_VALIDATION = env;
    if (configPath !== undefined) process.env.CONFIG_PATH = configPath;
  }
});

it.each([false, 'false', null, true, undefined])(
  'keeps retainedFileCleanup off for %p when startup validation is bypassed',
  async (retainedFileCleanup) => {
    const env = process.env.CONFIG_BYPASS_VALIDATION;
    const configPath = process.env.CONFIG_PATH;
    process.env.CONFIG_BYPASS_VALIDATION = 'true';
    delete process.env.CONFIG_PATH;
    try {
      const load = createCustomConfigLoader({
        defaultConfigPath: fixture('valid'),
        loadLocal: () => ({
          version: '1.3.18',
          fileConfig: {
            ...(retainedFileCleanup !== undefined && { retainedFileCleanup }),
            deletionRetryLimit: -1,
          },
        }),
      });
      await expect(load(false, { storageSelection: true })).resolves.toEqual({
        fileConfig: { retainedFileCleanup: false },
      });
    } finally {
      if (env === undefined) delete process.env.CONFIG_BYPASS_VALIDATION;
      else process.env.CONFIG_BYPASS_VALIDATION = env;
      if (configPath !== undefined) process.env.CONFIG_PATH = configPath;
    }
  },
);
