import fs from 'fs';
import os from 'os';
import path from 'path';
import { readPortableHooks } from './portable';

const $schema = 'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json';

let root: string;

beforeEach(async () => {
  root = await fs.promises.realpath(
    await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lc-portable-hooks-')),
  );
});

afterEach(() => fs.promises.rm(root, { recursive: true, force: true }));

const read = (document: unknown) =>
  readPortableHooks(document, { realRoot: root, dataDirectory: '/data', declaredVersion: '1.1.0' });

describe('readPortableHooks', () => {
  it('reads all five events', async () => {
    const events = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'];
    const { hooks, diagnostics } = await read({
      $schema,
      hooks: Object.fromEntries(events.map((event) => [event, [{ command: 'node' }]])),
    });
    expect(Object.keys(hooks)).toEqual(events);
    expect(diagnostics).toEqual([]);
  });

  it('takes an empty list of events', async () => {
    expect(await read({ $schema, hooks: {} })).toEqual({ hooks: {}, diagnostics: [] });
  });

  it('resolves the command and fills in placeholders in the arguments only', async () => {
    const { hooks } = await read({
      $schema,
      hooks: {
        PreToolUse: [
          {
            command: './hooks/check',
            args: ['${PLUGIN_ROOT}/policy.json', '--state=${PLUGIN_DATA}', '$HOME ${OTHER}'],
            extensions: { 'com.example.client': { setting: true } },
          },
          { command: '${PLUGIN_DATA}' },
        ],
      },
    });
    expect(hooks.PreToolUse).toEqual([
      {
        command: path.join(root, 'hooks', 'check'),
        args: [`${root}/policy.json`, '--state=/data', '$HOME ${OTHER}'],
      },
      { command: '${PLUGIN_DATA}', args: [] },
    ]);
  });

  it.each([
    ['an array', []],
    ['another version', { $schema: $schema.replace('1.1.0', '1.0.0'), hooks: {} }],
    ['no version', { hooks: {} }],
    ['a further field', { $schema, hooks: {}, description: 'x' }],
    ['no hooks', { $schema }],
    ['hooks as a list', { $schema, hooks: [] }],
  ])('loads no hook from a document with %s', async (_name, document) => {
    const { hooks, diagnostics } = await read(document);
    expect(hooks).toEqual({});
    expect(diagnostics).toMatchObject([{ code: 'hooks_invalid', location: 'hooks.json' }]);
  });

  it('leaves out only a wrong event', async () => {
    const good = [{ command: 'node' }];
    const { hooks, diagnostics } = await read({
      $schema,
      hooks: { SessionEnd: good, Stop: [], PostToolUse: { command: 'node' }, PreToolUse: good },
    });
    expect(Object.keys(hooks)).toEqual(['PreToolUse']);
    expect(diagnostics.map((issue) => issue.location)).toEqual([
      'hooks.json#/hooks/SessionEnd',
      'hooks.json#/hooks/Stop',
      'hooks.json#/hooks/PostToolUse',
    ]);
  });

  it.each([
    ['no object', 'node'],
    ['no command', {}],
    ['an empty command', { command: '' }],
    ['a shell command', { command: 'node check.js' }],
    ['an absolute command', { command: '/bin/sh' }],
    ['a command outside the package', { command: './../check' }],
    ['arguments that are no strings', { command: 'node', args: [1] }],
    ['a further field', { command: 'node', timeout: 5 }],
    ['wrong extensions', { command: 'node', extensions: { a: 1 } }],
  ])('leaves out only a handler with %s', async (_name, bad) => {
    const { hooks, diagnostics } = await read({
      $schema,
      hooks: { PreToolUse: [bad, { command: 'node' }] },
    });
    expect(hooks.PreToolUse).toEqual([{ command: 'node', args: [] }]);
    expect(diagnostics.map((issue) => issue.location)).toEqual(['hooks.json#/hooks/PreToolUse/0']);
  });
});
