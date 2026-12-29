import fs from 'fs';
import os from 'os';
import path from 'path';
import type { PluginHookCapabilities } from '~/agents/hooks';
import { pluginSchemaId } from './constants';
import { loadPlugin } from './load';

const CAPABILITIES: PluginHookCapabilities = {
  handlerTypes: new Set(['command'] as const),
  translateMatcher: ({ matcher }) => (matcher === 'Bash' ? 'execute_code' : undefined),
};

let base: string;
let root: string;
let dataRoot: string;

function skillDocument(name: string): string {
  return `---\nname: ${name}\ndescription: ${name} documents for the user on request.\n---\n\n# ${name}\n\nSteps to follow when the user asks.\n`;
}

async function write(relativePath: string, contents: string): Promise<void> {
  const target = path.join(root, relativePath);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await fs.promises.writeFile(target, contents);
}

async function writeManifest(overrides: Record<string, unknown> = {}): Promise<void> {
  await write(
    'plugin.json',
    JSON.stringify({ $schema: pluginSchemaId('plugin', '1.0.0'), name: 'demo', ...overrides }),
  );
}

function load() {
  return loadPlugin(root, { dataRoot, hookCapabilities: CAPABILITIES });
}

beforeEach(async () => {
  base = await fs.promises.realpath(
    await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lc-plugin-load-')),
  );
  root = path.join(base, 'demo');
  dataRoot = path.join(base, 'plugin-data');
  await fs.promises.mkdir(root, { recursive: true });
  await fs.promises.mkdir(dataRoot, { recursive: true });
});

afterEach(async () => {
  await fs.promises.rm(base, { recursive: true, force: true });
});

describe('loadPlugin', () => {
  it('loads a manifest-only plugin without reporting missing components', async () => {
    await writeManifest();
    const result = await load();
    expect(result.status).toBe('loaded');
    if (result.status !== 'loaded') {
      return;
    }
    expect(result.plugin.skills).toHaveLength(0);
    expect(result.plugin.mcpServers).toHaveLength(0);
    expect(result.plugin.diagnostics).toHaveLength(0);
  });

  it('creates the persistent plugin data directory', async () => {
    await writeManifest();
    const result = await load();
    expect(result.status).toBe('loaded');
    if (result.status !== 'loaded') {
      return;
    }
    const dataDirectory = path.join(dataRoot, 'demo');
    expect(result.plugin.dataDirectory).toBe(dataDirectory);
    expect((await fs.promises.stat(dataDirectory)).isDirectory()).toBe(true);
  });

  it('loads a package written for 1.1.0', async () => {
    await writeManifest({ $schema: pluginSchemaId('plugin', '1.1.0'), displayName: 'Demo' });
    await write('skills/summarize/SKILL.md', skillDocument('summarize'));
    await write(
      'mcp.json',
      JSON.stringify({
        $schema: pluginSchemaId('mcp', '1.1.0'),
        mcpServers: { local: { type: 'stdio', command: 'node' } },
      }),
    );
    const result = await load();
    expect(result).toMatchObject({
      status: 'loaded',
      plugin: {
        manifest: { displayName: 'Demo' },
        skills: [{ name: 'summarize' }],
        mcpServers: [{ name: 'local' }],
        diagnostics: [],
      },
    });
  });

  it('keeps what starts no program when the data directory cannot be created', async () => {
    await fs.promises.writeFile(path.join(dataRoot, 'demo'), 'occupied by a file');
    await writeManifest();
    await write('skills/summarize/SKILL.md', skillDocument('summarize'));
    await write(
      'mcp.json',
      JSON.stringify({
        $schema: pluginSchemaId('mcp', '1.0.0'),
        mcpServers: {
          local: { type: 'stdio', command: 'node' },
          remote: { type: 'streamable-http', url: 'https://deploy.example.com/mcp' },
        },
      }),
    );
    await write(
      'ai.librechat/hooks/hooks.json',
      JSON.stringify({
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'true' }] }] },
      }),
    );
    const result = await load();
    if (result.status !== 'loaded') {
      throw new Error('the plugin was rejected');
    }
    expect(result.plugin.skills.map((skill) => skill.name)).toEqual(['summarize']);
    expect(result.plugin.mcpServers.map((server) => server.name)).toEqual(['remote']);
    expect(result.plugin.hooks).toBeUndefined();
    expect(result.plugin.dataDirectory).toBeUndefined();
    expect(result.plugin.diagnostics.map((issue) => issue.code)).toEqual([
      'data_directory_unavailable',
      'mcp_server_invalid',
    ]);
  });

  it('starts no program for a data directory that exists but is read-only', async () => {
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const access = jest.spyOn(fs.promises, 'access').mockRejectedValueOnce(denied);
    await writeManifest();
    const result = await load();
    access.mockRestore();
    expect(result).toHaveProperty('plugin.diagnostics', [
      expect.objectContaining({ code: 'data_directory_unavailable' }),
    ]);
    expect(result).not.toHaveProperty('plugin.dataDirectory');
  });

  describe('portable hooks', () => {
    const document = (events: object, version: '1.0.0' | '1.1.0' = '1.1.0') =>
      JSON.stringify({ $schema: pluginSchemaId('hooks', version), hooks: events });

    beforeEach(() => writeManifest({ $schema: pluginSchemaId('plugin', '1.1.0') }));

    it('are read from hooks.json, with the folders of the plugin filled in', async () => {
      await write(
        'hooks.json',
        document({
          Stop: [{ command: 'node', args: ['${PLUGIN_ROOT}/end.js', '${PLUGIN_DATA}'] }],
        }),
      );
      const result = await load();
      expect(result).toHaveProperty('plugin.diagnostics', []);
      expect(result).toHaveProperty('plugin.portableHooks', {
        Stop: [{ command: 'node', args: [`${root}/end.js`, expect.stringContaining(dataRoot)] }],
      });
    });

    it('are left out alone when one has a mistake', async () => {
      await write(
        'hooks.json',
        document({ Stop: [{ command: 'node' }, { command: '' }], Later: [{ command: 'node' }] }),
      );
      const result = await load();
      expect(result).toHaveProperty('plugin.portableHooks', {
        Stop: [{ command: 'node', args: [] }],
      });
      expect(result).toHaveProperty('plugin.diagnostics', [
        expect.objectContaining({ code: 'hooks_invalid', location: 'hooks.json#/hooks/Stop/1' }),
        expect.objectContaining({ code: 'hooks_invalid', location: 'hooks.json#/hooks/Later' }),
      ]);
    });

    it.each([
      ['no JSON', '{'],
      ['of another version', JSON.stringify({ $schema: pluginSchemaId('plugin', '1.0.0') })],
    ])('do not run when the document is %s, and the rest of the plugin works', async (_, text) => {
      await write('hooks.json', text);
      await write('skills/summarize/SKILL.md', skillDocument('summarize'));
      const result = await load();
      expect(result).toHaveProperty('plugin.skills.length', 1);
      expect(result).toHaveProperty('plugin.diagnostics', [
        expect.objectContaining({ code: 'hooks_invalid', location: 'hooks.json' }),
      ]);
    });

    it('are reported when hooks are switched off', async () => {
      await write('hooks.json', document({ Stop: [{ command: 'node' }] }));
      const result = await loadPlugin(root, { dataRoot });
      expect(result).not.toHaveProperty('plugin.portableHooks');
      expect(result).toHaveProperty('plugin.diagnostics', [
        expect.objectContaining({ code: 'hooks_unsupported', location: 'hooks.json' }),
      ]);
    });

    it('gives the file no meaning in a 1.0.0 package', async () => {
      await writeManifest();
      await write('hooks.json', '{}');
      expect(await load()).toHaveProperty('plugin.diagnostics', []);
    });
  });

  it('loads skills, MCP servers, and extension hooks together', async () => {
    await writeManifest({ version: '1.2.0' });
    await write('skills/summarize/SKILL.md', skillDocument('summarize'));
    await write('skills/summarize/references/checklist.md', '- check\n');
    await write(
      'mcp.json',
      JSON.stringify({
        $schema: pluginSchemaId('mcp', '1.0.0'),
        mcpServers: { api: { type: 'streamable-http', url: 'https://example.com/mcp' } },
      }),
    );
    await write(
      'ai.librechat/hooks/hooks.json',
      JSON.stringify({
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo' }] }] },
      }),
    );

    const result = await load();
    expect(result.status).toBe('loaded');
    if (result.status !== 'loaded') {
      return;
    }
    expect(result.plugin.skills.map((skill) => skill.name)).toEqual(['summarize']);
    expect(result.plugin.skills[0].sourceMetadata.plugin).toBe('demo');
    expect(result.plugin.mcpServers.map((server) => server.name)).toEqual(['api']);
    expect(result.plugin.hooks?.plan.summary).toMatchObject({ declared: 1, ready: 1 });
  });

  it('gives plugin skills ids distinct from deployment skills of the same name', async () => {
    await writeManifest();
    await write('skills/summarize/SKILL.md', skillDocument('summarize'));
    const first = await load();

    root = path.join(base, 'other');
    await fs.promises.mkdir(root, { recursive: true });
    await writeManifest({ name: 'other' });
    await write('skills/summarize/SKILL.md', skillDocument('summarize'));
    const second = await load();

    expect(first.status === 'loaded' && second.status === 'loaded').toBe(true);
    if (first.status !== 'loaded' || second.status !== 'loaded') {
      return;
    }
    expect(first.plugin.skills[0]._id.toString()).not.toBe(second.plugin.skills[0]._id.toString());
  });

  describe('component isolation', () => {
    it('skips an invalid skill and keeps the valid one', async () => {
      await writeManifest();
      await write('skills/good/SKILL.md', skillDocument('good'));
      await write('skills/broken/SKILL.md', '---\nname: \n---\n');
      const result = await load();
      expect(result.status).toBe('loaded');
      if (result.status !== 'loaded') {
        return;
      }
      expect(result.plugin.skills.map((skill) => skill.name)).toEqual(['good']);
      expect(result.plugin.diagnostics.map((issue) => issue.code)).toContain('skill_invalid');
    });

    it('does not search deeper than the immediate children of skills/', async () => {
      await writeManifest();
      await write('skills/group/nested/SKILL.md', skillDocument('nested'));
      const result = await load();
      expect(result.status === 'loaded' && result.plugin.skills).toHaveLength(0);
    });

    it('treats a non-directory skills location as an invalid component type', async () => {
      await writeManifest();
      await write('skills', 'not a directory');
      const result = await load();
      expect(result.status).toBe('loaded');
      if (result.status !== 'loaded') {
        return;
      }
      expect(result.plugin.diagnostics.map((issue) => issue.code)).toContain(
        'component_location_invalid',
      );
    });

    it('disables MCP but keeps skills when mcp.json is malformed', async () => {
      await writeManifest();
      await write('skills/summarize/SKILL.md', skillDocument('summarize'));
      await write('mcp.json', '{ not json');
      const result = await load();
      expect(result.status).toBe('loaded');
      if (result.status !== 'loaded') {
        return;
      }
      expect(result.plugin.skills).toHaveLength(1);
      expect(result.plugin.mcpServers).toHaveLength(0);
      expect(result.plugin.diagnostics.map((issue) => issue.code)).toContain('mcp_invalid_json');
    });

    it('reports declared hooks as unexecuted when the host registers no capabilities', async () => {
      await writeManifest();
      await write(
        'ai.librechat/hooks/hooks.json',
        JSON.stringify({
          hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'echo' }] }] },
        }),
      );
      const result = await loadPlugin(root, { dataRoot });
      expect(result.status).toBe('loaded');
      if (result.status !== 'loaded') {
        return;
      }
      expect(result.plugin.hooks).toBeUndefined();
      expect(result.plugin.diagnostics.map((issue) => issue.code)).toContain('hooks_unsupported');
    });

    it('stays silent about hooks when a plugin declares none', async () => {
      await writeManifest();
      const result = await loadPlugin(root, { dataRoot });
      expect(result.status === 'loaded' && result.plugin.diagnostics).toHaveLength(0);
    });

    it('reports a matcher the host cannot translate instead of running it', async () => {
      await writeManifest();
      await write(
        'ai.librechat/hooks/hooks.json',
        JSON.stringify({
          hooks: {
            PreToolUse: [{ matcher: 'Unknown', hooks: [{ type: 'command', command: 'echo' }] }],
          },
        }),
      );
      const result = await load();
      expect(result.status).toBe('loaded');
      if (result.status !== 'loaded') {
        return;
      }
      expect(result.plugin.hooks?.plan.summary).toMatchObject({ declared: 1, ready: 0 });
      expect(result.plugin.diagnostics.map((issue) => issue.code)).toContain('hooks_unsupported');
    });

    it('keeps other components when the hooks document is malformed', async () => {
      await writeManifest();
      await write('skills/summarize/SKILL.md', skillDocument('summarize'));
      await write('ai.librechat/hooks/hooks.json', JSON.stringify({ hooks: { PreToolUse: 'no' } }));
      const result = await load();
      expect(result.status).toBe('loaded');
      if (result.status !== 'loaded') {
        return;
      }
      expect(result.plugin.skills).toHaveLength(1);
      expect(result.plugin.hooks).toBeUndefined();
      expect(result.plugin.diagnostics.map((issue) => issue.code)).toContain('hooks_invalid');
    });
  });

  describe('rejection', () => {
    it('rejects a plugin with no manifest', async () => {
      const result = await load();
      expect(result.status).toBe('rejected');
      expect(result.status === 'rejected' && result.diagnostics[0].code).toBe('manifest_missing');
    });

    it('rejects a plugin whose manifest is not valid JSON', async () => {
      await write('plugin.json', '{ nope');
      const result = await load();
      expect(result.status === 'rejected' && result.diagnostics[0].code).toBe(
        'manifest_invalid_json',
      );
    });

    it('does not load components when the manifest is rejected', async () => {
      await write('plugin.json', JSON.stringify({ $schema: pluginSchemaId('plugin', '1.0.0') }));
      await write('skills/summarize/SKILL.md', skillDocument('summarize'));
      const result = await load();
      expect(result.status).toBe('rejected');
    });
  });

  describe('supporting files of a skill', () => {
    async function link(target: string, relativePath: string): Promise<void> {
      const location = path.join(root, relativePath);
      await fs.promises.mkdir(path.dirname(location), { recursive: true });
      await fs.promises.symlink(target, location);
    }

    async function loadSkill() {
      const result = await load();
      if (result.status !== 'loaded' || result.plugin.skills.length !== 1) {
        throw new Error('the skill was not loaded');
      }
      return { files: result.plugin.skills[0].files, diagnostics: result.plugin.diagnostics };
    }

    beforeEach(async () => {
      await writeManifest();
      await write('skills/summarize/SKILL.md', skillDocument('summarize'));
      await write('skills/summarize/notes.md', 'notes');
    });

    it('follows links to files and directories inside the plugin', async () => {
      await write('shared/style.md', 'style');
      await write('shared/more/tone.md', 'tone');
      await link(path.join(root, 'shared/style.md'), 'skills/summarize/style.md');
      await link(path.join(root, 'shared/more'), 'skills/summarize/more');

      const { files, diagnostics } = await loadSkill();
      expect(files.map((file) => [file.relativePath, file.content])).toEqual([
        ['more/tone.md', 'tone'],
        ['notes.md', 'notes'],
        ['style.md', 'style'],
      ]);
      expect(diagnostics).toEqual([]);
    });

    it('leaves out only the links it must not or cannot follow', async () => {
      await fs.promises.writeFile(path.join(base, 'outside.md'), 'outside');
      await link(path.join(base, 'outside.md'), 'skills/summarize/outside.md');
      await link(path.join(root, 'absent.md'), 'skills/summarize/absent.md');
      await link(path.join(root, 'skills/summarize'), 'skills/summarize/again');

      const { files, diagnostics } = await loadSkill();
      expect(files.map((file) => file.relativePath)).toEqual(['notes.md']);
      expect(diagnostics.map((issue) => [issue.code, issue.location]).sort()).toEqual([
        ['skill_file_skipped', 'skills/summarize/absent.md'],
        ['skill_file_skipped', 'skills/summarize/again'],
        ['skill_file_skipped', 'skills/summarize/outside.md'],
      ]);
    });

    it('leaves out a link as a whole once the package links to too many files', async () => {
      await write('shared/one.md', '1');
      await write('shared/two.md', '2');
      await link(path.join(root, 'shared'), 'skills/summarize/a');
      await link(path.join(root, 'shared'), 'skills/summarize/b');

      const result = await loadPlugin(root, { dataRoot, maxLinkedFiles: 5 });
      if (result.status !== 'loaded') {
        throw new Error('the plugin was rejected');
      }
      expect(result.plugin.skills[0].files.map((file) => file.relativePath)).toEqual([
        'a/one.md',
        'a/two.md',
        'notes.md',
      ]);
      expect(result.plugin.diagnostics.map((issue) => [issue.code, issue.location])).toEqual([
        ['skill_file_skipped', 'skills/summarize/b'],
      ]);
    });

    it('stops at the limit for folders that link to each other', async () => {
      for (let i = 0; i < 40; i++) {
        await write(`chain/${i}/file.md`, 'x');
        await link(path.join(root, `chain/${i + 1}`), `chain/${i}/left`);
        await link(path.join(root, `chain/${i + 1}`), `chain/${i}/right`);
      }
      await link(path.join(root, 'chain/0'), 'skills/summarize/chain');

      const { files, diagnostics } = await loadSkill();
      expect(files.map((file) => file.relativePath)).toEqual(['notes.md']);
      expect(diagnostics.map((issue) => issue.location)).toContain('skills/summarize/chain');
    });

    it('keeps files by the names they came with', async () => {
      const names = ['100%.md', 'Prüfliste (2).md', 'style guide.md', '資料.md'];
      for (const name of names) {
        await write(`skills/summarize/${name}`, name);
      }
      const { files, diagnostics } = await loadSkill();
      expect(files.map((file) => file.relativePath).sort()).toEqual([...names, 'notes.md'].sort());
      expect(diagnostics).toEqual([]);
    });

    it('leaves out only the file whose name LibreChat cannot serve', async () => {
      /** Windows itself refuses such names. */
      if (process.platform === 'win32') {
        return;
      }
      await write('skills/summarize/a "quoted" name.md', 'style');
      const { files, diagnostics } = await loadSkill();
      expect(files.map((file) => file.relativePath)).toEqual(['notes.md']);
      expect(diagnostics.map((issue) => issue.location)).toEqual([
        'skills/summarize/a "quoted" name.md',
      ]);
    });
  });

  describe('path containment', () => {
    it('skips a skill whose SKILL.md is a symlink escaping the plugin root', async () => {
      await writeManifest();
      const outside = path.join(base, 'outside');
      await fs.promises.mkdir(outside, { recursive: true });
      await fs.promises.writeFile(path.join(outside, 'SKILL.md'), skillDocument('escaped'));
      await fs.promises.mkdir(path.join(root, 'skills', 'escaped'), { recursive: true });
      await fs.promises.symlink(
        path.join(outside, 'SKILL.md'),
        path.join(root, 'skills', 'escaped', 'SKILL.md'),
      );

      const result = await load();
      expect(result.status).toBe('loaded');
      if (result.status !== 'loaded') {
        return;
      }
      expect(result.plugin.skills).toHaveLength(0);
      expect(result.plugin.diagnostics.map((issue) => issue.code)).toContain('path_escape');
    });

    it('accepts a symlink that resolves within the plugin root', async () => {
      await writeManifest();
      await write('shared/SKILL.md', skillDocument('shared'));
      await fs.promises.mkdir(path.join(root, 'skills', 'shared'), { recursive: true });
      await fs.promises.symlink(
        path.join(root, 'shared', 'SKILL.md'),
        path.join(root, 'skills', 'shared', 'SKILL.md'),
      );

      const result = await load();
      expect(result.status === 'loaded' && result.plugin.skills.map((s) => s.name)).toEqual([
        'shared',
      ]);
    });
  });
});
