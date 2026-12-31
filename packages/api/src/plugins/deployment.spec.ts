import fs from 'fs';
import os from 'os';
import path from 'path';
import { logger } from '@librechat/data-schemas';
import {
  loadPluginsFromDirectory,
  initializeDeploymentPlugins,
  resolveDeploymentPluginDirectory,
} from './deployment';
import { pluginSchemaId, DEPLOYMENT_PLUGINS_DIR_ENV } from './constants';
import { commandExecutorCapabilities } from '~/agents/hooks';

let base: string;
let pluginsDir: string;

function skillDocument(name: string): string {
  return `---\nname: ${name}\ndescription: ${name} documents for the user on request.\n---\n\n# ${name}\n\nSteps to follow.\n`;
}

async function writePlugin(
  directoryName: string,
  files: Record<string, string>,
  manifest: Record<string, unknown> | null = {},
): Promise<void> {
  const root = path.join(pluginsDir, directoryName);
  await fs.promises.mkdir(root, { recursive: true });
  if (manifest !== null) {
    files['plugin.json'] = JSON.stringify({
      $schema: pluginSchemaId('plugin', '1.0.0'),
      name: directoryName,
      ...manifest,
    });
  }
  for (const [relativePath, contents] of Object.entries(files)) {
    const target = path.join(root, relativePath);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, contents);
  }
}

function mcpDocument(servers: Record<string, unknown>): string {
  return JSON.stringify({ $schema: pluginSchemaId('mcp', '1.0.0'), mcpServers: servers });
}

function load() {
  return loadPluginsFromDirectory(pluginsDir, { projectRoot: base, env: {} });
}

beforeEach(async () => {
  base = await fs.promises.realpath(
    await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lc-plugin-deploy-')),
  );
  pluginsDir = path.join(base, 'plugin');
  await fs.promises.mkdir(pluginsDir, { recursive: true });
});

afterEach(async () => {
  await fs.promises.rm(base, { recursive: true, force: true });
});

describe('resolveDeploymentPluginDirectory', () => {
  it('defaults to plugin/ under the project root', () => {
    const resolved = resolveDeploymentPluginDirectory({ projectRoot: base, env: {} });
    expect(resolved).toEqual({ directory: pluginsDir, explicitlyConfigured: false });
  });

  it('honors an absolute configured directory', () => {
    const directory = path.join(base, 'configured-plugins');
    const resolved = resolveDeploymentPluginDirectory({
      projectRoot: base,
      env: { [DEPLOYMENT_PLUGINS_DIR_ENV]: directory },
    });
    expect(resolved).toEqual({ directory, explicitlyConfigured: true });
  });
});

describe('the guards that plugins declare', () => {
  const HOOKS = 'ai.librechat/hooks/hooks.json';
  const handler = { type: 'command', command: 'exit 0', commandWindows: 'exit 0' };
  const hooks = (events: Record<string, unknown>) => JSON.stringify({ hooks: events });
  const guard = (matcher: string) =>
    hooks({ PreToolUse: [{ matcher, hooks: [handler, { ...handler, timeout: 5 }] }] });

  function start(requireGuards: boolean, hooksOn = true, hookTimeoutMs = 60_000) {
    return initializeDeploymentPlugins({
      projectRoot: base,
      env: {},
      config: { maxLinkedFiles: 100, onGuardFailure: 'ask', requireGuards, hookTimeoutMs },
      ...(hooksOn && { hookCapabilities: commandExecutorCapabilities }),
    });
  }

  beforeEach(() => {
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await initializeDeploymentPlugins({ projectRoot: path.join(base, 'none'), env: {} });
  });

  const latest = { $schema: pluginSchemaId('plugin', '1.1.0') };
  const portable = (events: Record<string, unknown>) =>
    JSON.stringify({ $schema: pluginSchemaId('hooks', '1.1.0'), hooks: events });
  it.each<[string, Record<string, string>, Record<string, unknown> | null, boolean, number]>([
    ['hooks are switched off', { [HOOKS]: guard('Bash') }, {}, false, 2],
    ['its tool does not exist here', { [HOOKS]: guard('Glob') }, {}, true, 2],
    ['the package has no manifest', { [HOOKS]: guard('Bash') }, null, true, 2],
    ['the document is no JSON', { [HOOKS]: '{' }, {}, true, 1],
    ['the document is no hooks document', { [HOOKS]: '[]' }, {}, true, 1],
    ['its group cannot be read', { [HOOKS]: hooks({ PreToolUse: 'no' }) }, {}, true, 1],
    [
      'its handler cannot be read',
      { [HOOKS]: hooks({ PreToolUse: [{ hooks: [1] }] }) },
      {},
      true,
      1,
    ],
    [
      'only one of two can be read',
      { [HOOKS]: hooks({ UserPromptSubmit: [{ hooks: [handler, { type: 'command' }] }] }) },
      {},
      true,
      1,
    ],
    [
      'it is for another event',
      { [HOOKS]: hooks({ PermissionRequest: [{ hooks: [handler] }] }) },
      {},
      true,
      1,
    ],
    [
      'it is portable and hooks are switched off',
      { 'hooks.json': portable({ PreToolUse: [{ command: 'check' }] }) },
      latest,
      false,
      1,
    ],
    [
      'its portable document has a mistake',
      { 'hooks.json': portable({ PreToolUse: [{ command: 'check', timeout: 5 }] }) },
      latest,
      true,
      1,
    ],
    [
      'its portable document has groups as our own format does',
      { 'hooks.json': portable({ PreToolUse: [{ command: 'check', hooks: [] }] }) },
      latest,
      true,
      1,
    ],
  ])('are required, but %s: the start ends', async (_case, files, manifest, hooksOn, count) => {
    await writePlugin('keeper', files, manifest);
    await expect(start(true, hooksOn)).rejects.toThrow(`hooks.json (${count})`);
    /** Without the setting, the same package leaves LibreChat running. */
    await expect(start(false, hooksOn)).resolves.toBeDefined();
  });

  it('are required, but the data folder cannot be written: the start ends', async () => {
    await writePlugin('keeper', { [HOOKS]: guard('Bash') });
    await fs.promises.mkdir(path.join(base, 'data'));
    await fs.promises.writeFile(path.join(base, 'data', 'plugins'), 'a file');
    await expect(start(true)).rejects.toThrow('hooks.json (2)');
  });

  it('are required, but a second package has the same name: the start ends', async () => {
    await writePlugin('a', { [HOOKS]: guard('Bash') }, { name: 'keeper' });
    await writePlugin('b', { [HOOKS]: guard('Bash') }, { name: 'keeper' });
    await expect(start(true)).rejects.toThrow(
      path.join('b', 'ai.librechat', 'hooks', 'hooks.json'),
    );
  });

  it.each<[string, Record<string, string>, Record<string, unknown>]>([
    ['all are ready', { [HOOKS]: guard('Bash|mcp__github__.*') }, {}],
    [
      'all portable ones are ready',
      { 'hooks.json': portable({ PreToolUse: [{ command: 'check' }] }) },
      latest,
    ],
    ['there is none', {}, {}],
    [
      'only a hook that refuses nothing is missing',
      { [HOOKS]: hooks({ Setup: [{ hooks: [handler] }] }) },
      {},
    ],
    ['a file has the name of portable hooks in version 1.0.0', { 'hooks.json': '{' }, {}],
  ])('are required, and %s: LibreChat starts', async (_case, files, manifest) => {
    await writePlugin('keeper', files, manifest);
    await expect(start(true)).resolves.toBeDefined();
  });

  it('are required, and a package has both kinds: each document is counted by itself', async () => {
    const wrong = portable({ PreToolUse: [{ command: 'check' }, { command: 'check', hooks: [] }] });
    const right = portable({ PreToolUse: [{ command: 'check' }] });
    const own = path.join('keeper', 'ai.librechat', 'hooks', 'hooks.json');
    const other = path.join('keeper', 'hooks.json');

    await writePlugin('keeper', { [HOOKS]: guard('Glob'), 'hooks.json': wrong }, latest);
    const both = await start(true).catch((error: Error) => error.message);
    expect(both).toContain(`${own} (2)`);
    expect(both).toContain(`${other} (1)`);

    await writePlugin('keeper', { [HOOKS]: guard('Glob'), 'hooks.json': right }, latest);
    const one = await start(true).catch((error: Error) => error.message);
    expect(one).toContain(`${own} (2)`);
    expect(one).not.toContain(`${other} (`);

    await writePlugin('keeper', { [HOOKS]: guard('Bash'), 'hooks.json': right }, latest);
    await expect(start(true)).resolves.toBeDefined();
  });

  it('are required, and there is no plugin folder: LibreChat starts', async () => {
    await fs.promises.rm(pluginsDir, { recursive: true });
    await expect(start(true)).resolves.toBeDefined();
  });

  it('give two processes one fingerprint only when both run the same', async () => {
    await writePlugin('keeper', { [HOOKS]: guard('Bash') });
    const first = (await start(true)).fingerprint();
    expect((await start(false)).fingerprint()).toBe(first);
    expect((await start(false, false)).fingerprint()).not.toBe(first);

    await writePlugin('keeper', { [HOOKS]: guard('Write') });
    const changed = (await start(false)).fingerprint();
    expect(changed).not.toBe(first);
    await writePlugin('other', {});
    expect((await start(false)).fingerprint()).not.toBe(changed);
  });

  it('ignores portable event order but distinguishes handler order within an event', async () => {
    const fingerprint = async (events: Record<string, unknown>) => {
      await writePlugin('keeper', { 'hooks.json': portable(events) }, latest);
      return (await start(true)).fingerprint();
    };
    const before = [{ command: 'check' }, { command: 'record' }];
    const after = [{ command: 'report' }];
    const web = await fingerprint({ PreToolUse: before, PostToolUse: after });
    expect(await fingerprint({ PostToolUse: after, PreToolUse: before })).toBe(web);
    expect(await fingerprint({ PreToolUse: [...before].reverse(), PostToolUse: after })).not.toBe(
      web,
    );
  });

  it('give portable guards with another command or time limit another fingerprint', async () => {
    const seen = new Set<string>();
    for (const command of ['check', 'other']) {
      const hooks = portable({ PreToolUse: [{ command }] });
      await writePlugin('keeper', { 'hooks.json': hooks }, latest);
      seen.add((await start(false)).fingerprint());
    }
    seen.add((await start(false, true, 5_000)).fingerprint());
    expect(seen.size).toBe(3);
  });

  it('give a guard with another condition or another written name another fingerprint', async () => {
    const seen = new Set<string>();
    const groups = [
      { matcher: 'Bash' },
      { matcher: 'bash_tool' },
      { matcher: 'Bash', if: 'Bash(git commit:*)' },
      { matcher: 'Bash', if: 'Bash(git status:*)' },
    ];
    for (const group of groups) {
      const hooks = { PreToolUse: [{ ...group, hooks: [{ type: 'command', command: 'true' }] }] };
      await writePlugin('keeper', { [HOOKS]: JSON.stringify({ hooks }) });
      seen.add((await start(false)).fingerprint());
    }
    expect(seen.size).toBe(groups.length);
  });
});

describe('loadPluginsFromDirectory', () => {
  it('returns an empty registry when the directory is absent and unconfigured', async () => {
    const registry = await loadPluginsFromDirectory(path.join(base, 'missing'), { env: {} });
    expect(registry.list()).toHaveLength(0);
  });

  it('throws when an explicitly configured directory is absent', async () => {
    await expect(
      loadPluginsFromDirectory(path.join(base, 'missing'), {
        env: {},
        explicitlyConfigured: true,
      }),
    ).rejects.toThrow(/could not be read/);
  });

  it('loads each immediate child directory as one plugin', async () => {
    await writePlugin('alpha', { 'skills/alpha-skill/SKILL.md': skillDocument('alpha-skill') });
    await writePlugin('beta', {
      'mcp.json': mcpDocument({ beta: { type: 'streamable-http', url: 'https://b.example/mcp' } }),
    });

    const registry = await load();
    expect(registry.list().map((plugin) => plugin.manifest.name)).toEqual(['alpha', 'beta']);
    expect(registry.skills().map((skill) => skill.name)).toEqual(['alpha-skill']);
    expect(Object.keys(registry.mcpServers())).toEqual(['beta']);
  });

  it('creates a persistent data directory per plugin', async () => {
    await writePlugin('alpha', {});
    const registry = await load();
    const dataDirectory = path.join(base, 'data/plugins', 'alpha');
    expect(registry.list()[0].dataDirectory).toBe(dataDirectory);
    expect((await fs.promises.stat(dataDirectory)).isDirectory()).toBe(true);
  });

  it('skips a rejected plugin and keeps the rest', async () => {
    await writePlugin('broken', { 'plugin.json': '{ not json' }, null);
    await writePlugin('good', { 'skills/good-skill/SKILL.md': skillDocument('good-skill') });

    const registry = await load();
    expect(registry.list().map((plugin) => plugin.manifest.name)).toEqual(['good']);
    expect(registry.diagnostics().map((issue) => issue.code)).toContain('manifest_invalid_json');
  });

  it('ignores loose files beside the plugin directories', async () => {
    await fs.promises.writeFile(path.join(pluginsDir, 'README.md'), 'not a plugin');
    await writePlugin('alpha', {});
    const registry = await load();
    expect(registry.list()).toHaveLength(1);
  });

  it('loads skills when the data root cannot be created', async () => {
    await fs.promises.writeFile(path.join(base, 'data'), 'occupied by a file');
    await writePlugin('alpha', { 'skills/alpha-skill/SKILL.md': skillDocument('alpha-skill') });

    const registry = await load();
    expect(registry.skills().map((skill) => skill.name)).toEqual(['alpha-skill']);
    expect(registry.diagnostics().map((issue) => issue.code)).toContain(
      'data_directory_unavailable',
    );
  });

  it('identifies a rejected plugin by its directory', async () => {
    await writePlugin('broken-one', { 'plugin.json': '{ not json' }, null);
    await writePlugin('broken-two', { 'plugin.json': '{ also not json' }, null);

    const registry = await load();
    const locations = registry.diagnostics().map((issue) => issue.location);
    expect(locations).toContain(path.join(pluginsDir, 'broken-one') + '/plugin.json');
    expect(locations).toContain(path.join(pluginsDir, 'broken-two') + '/plugin.json');
  });

  describe('name conflicts', () => {
    it('refuses a second plugin claiming the same manifest name', async () => {
      await writePlugin('first', {}, { name: 'shared-name' });
      await writePlugin('second', {}, { name: 'shared-name' });

      const registry = await load();
      expect(registry.list()).toHaveLength(1);
      expect(registry.diagnostics().map((issue) => issue.code)).toContain('manifest_name_conflict');
    });

    it('does not let a refused duplicate contribute components', async () => {
      await writePlugin(
        'first',
        { 'skills/from-first/SKILL.md': skillDocument('from-first') },
        { name: 'shared-name' },
      );
      await writePlugin(
        'second',
        { 'skills/from-second/SKILL.md': skillDocument('from-second') },
        { name: 'shared-name' },
      );

      const registry = await load();
      expect(registry.skills().map((skill) => skill.name)).toEqual(['from-first']);
    });

    it('loads the same skill of two plugins under two names and reports it', async () => {
      const files = {
        'skills/shared/SKILL.md': skillDocument('shared'),
        'skills/shared/a.md': 'a',
      };
      await writePlugin('alpha', files);
      await writePlugin('beta', files);

      const registry = await load();
      const skills = registry.skills();
      expect(skills.map((skill) => skill.name)).toEqual(['shared', 'beta-shared']);
      expect(new Set(skills.map((skill) => skill._id.toString())).size).toBe(2);
      expect(new Set(skills.flatMap((skill) => skill.files.map((file) => file.file_id))).size).toBe(
        2,
      );
      expect(registry.diagnostics()).toEqual([
        {
          code: 'skill_renamed',
          severity: 'warning',
          message: 'Skill "shared" is called "beta-shared" in LibreChat',
          location: 'skills/shared',
          plugin: 'beta',
        },
      ]);
    });

    it('gives a skill named like a word of the app another name', async () => {
      await writePlugin('alpha', { 'skills/help/SKILL.md': skillDocument('help') });
      const registry = await load();
      expect(registry.skills().map((skill) => skill.name)).toEqual(['alpha-help']);
      expect(registry.diagnostics().map((issue) => issue.code)).toEqual(['skill_renamed']);
    });

    it('loads servers of one name from two plugins and says what the second is called', async () => {
      const server = (host: string) =>
        mcpDocument({ github: { type: 'streamable-http', url: `https://${host}/mcp` } });
      await writePlugin('alpha', { 'mcp.json': server('a.example') });
      await writePlugin('beta', { 'mcp.json': server('b.example') });

      const registry = await load();
      expect(registry.mcpServers()).toMatchObject({
        github: { url: 'https://a.example/mcp' },
        'beta-github': { url: 'https://b.example/mcp', title: 'github' },
      });
      expect(registry.diagnostics()).toEqual([
        expect.objectContaining({
          code: 'mcp_server_renamed',
          message: expect.stringContaining('"beta-github"'),
          location: 'mcp.json',
          plugin: 'beta',
        }),
      ]);
    });
  });
});

describe('the log lines about plugins', () => {
  const lines: string[] = [];
  const keep = (line: object) => {
    lines.push(String(line));
    return logger;
  };

  beforeEach(() => {
    lines.length = 0;
    jest.spyOn(logger, 'error').mockImplementation(keep);
    jest.spyOn(logger, 'warn').mockImplementation(keep);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await initializeDeploymentPlugins({ projectRoot: path.join(base, 'none'), env: {} });
  });

  it('name the plugin of a warning, so that two plugins with the same mistake can be told apart', async () => {
    const twice = {
      'skills/a/SKILL.md': skillDocument('review'),
      'skills/b/SKILL.md': skillDocument('review'),
    };
    await writePlugin('one', twice);
    await writePlugin('two', twice);
    await initializeDeploymentPlugins({ projectRoot: base, env: {} });
    const rest =
      'Skill "review" is declared more than once in this plugin; the later directory was skipped (skills/b)';
    const same = lines.filter((line) => line.endsWith(rest)).sort();
    expect(same).toEqual([`[agentPlugins] one: ${rest}`, `[agentPlugins] two: ${rest}`]);
  });

  it('name the plugin of an error', async () => {
    await writePlugin('one', {});
    await fs.promises.mkdir(path.join(base, 'data'));
    await fs.promises.writeFile(path.join(base, 'data', 'plugins'), 'a file');
    await initializeDeploymentPlugins({ projectRoot: base, env: {} });
    expect(lines).toEqual([
      expect.stringMatching(
        /^\[agentPlugins\] one: The persistent data directory is not available/,
      ),
    ]);
  });

  it('leave a package that was not loaded to its message and its folder', async () => {
    await writePlugin('first', {}, { name: 'shared' });
    await writePlugin('second', {}, { name: 'shared' });
    await initializeDeploymentPlugins({ projectRoot: base, env: {} });
    const [first, second] = ['first', 'second'].map((name) => path.join(pluginsDir, name));
    expect(lines).toEqual([
      `[agentPlugins] Plugin name "shared" is already claimed by ${first}; this package was skipped (${second})`,
    ]);
  });
});
