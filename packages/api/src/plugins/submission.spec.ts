import fs from 'fs';
import os from 'os';
import path from 'path';
import type { SubmissionVerdict } from '~/agents/hooks/submission';
import {
  checkPluginSubmission,
  startDeploymentPluginSession,
  startsDeploymentPluginSessions,
  getSubmissionPlugins,
  getDeploymentPluginHookCapabilities,
} from './runtime';
import { initializeDeploymentPlugins } from './deployment';
import { pluginSchemaId } from './constants';

let base: string;
let pluginsDir: string;

/** What the program reads and says. It also writes down what it was given. */
interface Program {
  say?: object;
  code?: number;
  display?: string;
  once?: boolean;
  /** Its first run does not end by itself. */
  stuck?: boolean;
  onFailure?: string;
}

const SOURCE = (say: object | undefined, code: number, stuck: boolean) => `
const fs = require('node:fs');
const path = require('node:path');
const input = fs.readFileSync(0, 'utf8');
const log = path.join(process.env.PLUGIN_DATA, 'seen.log');
if (${stuck} && !fs.existsSync(log)) setInterval(() => {}, 1000);
fs.appendFileSync(log, input.trim() + '\\n');
${say ? `process.stdout.write(${JSON.stringify(JSON.stringify(say))});` : ''}
process.exitCode = ${code};
`;

async function writePlugin(
  name: string,
  { say, code = 0, display, once, stuck = false, onFailure }: Program,
): Promise<void> {
  const root = path.join(pluginsDir, name);
  const hooks = path.join(root, 'ai.librechat', 'hooks');
  await fs.promises.mkdir(hooks, { recursive: true });
  await fs.promises.writeFile(
    path.join(root, 'plugin.json'),
    JSON.stringify({
      $schema: pluginSchemaId('plugin', '1.1.0'),
      name,
      ...(display && { displayName: display }),
    }),
  );
  await fs.promises.writeFile(path.join(root, 'hook.cjs'), SOURCE(say, code, stuck));
  const command = 'node "${PLUGIN_ROOT}/hook.cjs"';
  const handler = {
    type: 'command',
    command,
    commandWindows: command,
    ...(once && { once }),
    ...(onFailure && { onFailure }),
  };
  await fs.promises.writeFile(
    path.join(hooks, 'hooks.json'),
    JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [handler] }] } }),
  );
}

async function load(): Promise<void> {
  await initializeDeploymentPlugins({
    projectRoot: base,
    env: {
      DEPLOYMENT_PLUGINS_DIR: pluginsDir,
      DEPLOYMENT_PLUGIN_DATA_DIR: path.join(base, 'data'),
    },
    hookCapabilities: getDeploymentPluginHookCapabilities({
      ...process.env,
      DEPLOYMENT_PLUGIN_HOOKS: 'true',
    }),
  });
}

const check = (
  prompt: string,
  sessionId = 'chat-1',
  signal = AbortSignal.timeout(30_000),
): Promise<SubmissionVerdict> =>
  checkPluginSubmission({ prompt, sessionId, userId: 'user-1', canAsk: true }, signal);

/** Every input the programs were given, one per line. */
async function seen(): Promise<Record<string, unknown>[]> {
  const files = await fs.promises.readdir(path.join(base, 'data'), { recursive: true });
  const logs = files.filter((file) => file.endsWith('seen.log'));
  const texts = await Promise.all(
    logs.map((file) => fs.promises.readFile(path.join(base, 'data', file), 'utf8')),
  );
  return texts.flatMap((text) =>
    text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
  );
}

beforeEach(async () => {
  base = await fs.promises.realpath(
    await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lc-plugin-message-')),
  );
  pluginsDir = path.join(base, 'plugin');
  await fs.promises.mkdir(pluginsDir, { recursive: true });
});

afterEach(async () => {
  await initializeDeploymentPlugins({ projectRoot: path.join(base, 'none'), env: {} });
  await fs.promises.rm(base, { recursive: true, force: true });
});

describe('plugins that read messages', () => {
  it('are none when no plugin has such a hook', async () => {
    await load();
    expect(getSubmissionPlugins()).toBeUndefined();
  });

  it('get the text and the ids, and what they add keeps their names', async () => {
    await writePlugin('calendar', {
      display: 'Release calendar',
      say: {
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: 'Freeze starts on Friday.',
        },
      },
    });
    await load();
    await expect(check('When do we ship?')).resolves.toEqual({
      ok: true,
      context: [{ plugin: 'Release calendar', text: 'Freeze starts on Friday.' }],
    });
    const [input] = await seen();
    expect(input).toMatchObject({
      prompt: 'When do we ship?',
      session_id: 'chat-1',
      hook_event_name: 'UserPromptSubmit',
    });
    expect(JSON.stringify(input)).not.toContain('user-1');
  });

  it('refuse a message with their reason', async () => {
    await writePlugin('guard', { say: { decision: 'block', reason: 'No codenames.' } });
    await load();
    await expect(check('Aurora')).resolves.toEqual({
      ok: false,
      code: 'prompt_refused',
      plugin: 'guard',
      reason: 'No codenames.',
    });
  });

  it('that crash stop the message, and it can be sent all the same', async () => {
    await writePlugin('broken', { code: 1 });
    await load();
    expect(getSubmissionPlugins()).toMatchObject({
      unanswered: [{ plugin: 'broken', failures: [{}] }],
    });
    await expect(check('hello')).resolves.toMatchObject({
      ok: false,
      code: 'prompt_check_failed',
      plugin: 'broken',
      canSend: true,
    });
  });

  it('are all asked, and a refusal wins over a crash', async () => {
    await writePlugin('a-broken', { code: 1 });
    await writePlugin('b-guard', { say: { decision: 'block', reason: 'No.' } });
    await load();
    await expect(check('hello')).resolves.toMatchObject({ plugin: 'b-guard', reason: 'No.' });
    expect(await seen()).toHaveLength(2);
  });

  it('that are asked once per chat are asked again about a message that comes back', async () => {
    await writePlugin('guard', { once: true, say: { decision: 'block', reason: 'No.' } });
    await load();
    await expect(check('first')).resolves.toMatchObject({ ok: false });
    await expect(check('second')).resolves.toMatchObject({ ok: false });
    expect(await seen()).toHaveLength(2);
  });

  it('that are asked once per chat read every message until one was let through', async () => {
    await writePlugin('guard', { once: true, say: { decision: 'block', reason: 'No.' } });
    await load();
    const both = await Promise.all([check('first'), check('second')]);
    expect(both.map(({ ok }) => ok)).toEqual([false, false]);
    expect(await seen()).toHaveLength(2);
  });

  it('that are asked once per chat are asked again after a message sent without their check', async () => {
    await writePlugin('broken', { once: true, code: 1 });
    await load();
    const message = { prompt: 'hello', sessionId: 'chat-1', userId: 'user-1', canAsk: true };
    const unchecked = checkPluginSubmission(
      { ...message, sendUnchecked: true },
      AbortSignal.timeout(30_000),
    );
    await expect(unchecked).resolves.toMatchObject({ ok: true });
    await expect(check('second')).resolves.toMatchObject({ code: 'prompt_check_failed' });
    expect(await seen()).toHaveLength(2);
  });

  it('that are asked once per chat are asked again when nobody waited for their answer', async () => {
    await writePlugin('guard', { once: true, stuck: true });
    await load();
    const left = new AbortController();
    const first = check('first', 'chat-1', left.signal);
    while ((await seen().catch(() => [])).length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    left.abort();
    await expect(first).rejects.toThrow();
    await expect(check('second')).resolves.toMatchObject({ ok: true });
    expect(await seen()).toHaveLength(2);
    await expect(check('third')).resolves.toMatchObject({ ok: true });
    expect(await seen()).toHaveLength(2);
  });
});

describe('plugins with portable hooks', () => {
  /** Each handler answers with its text, or fails where it has none. */
  async function writePortable(name: string, events: Record<string, (object | null)[]>) {
    const root = path.join(pluginsDir, name);
    await fs.promises.mkdir(root, { recursive: true });
    await fs.promises.writeFile(
      path.join(root, 'plugin.json'),
      JSON.stringify({
        $schema: pluginSchemaId('plugin', '1.1.0'),
        name,
        displayName: `My ${name}`,
      }),
    );
    const hooks: Record<string, object[]> = {};
    for (const [event, says] of Object.entries(events)) {
      hooks[event] = says.map((_, index) => ({
        command: 'node',
        args: [`\${PLUGIN_ROOT}/${event}-${index}.cjs`],
      }));
      await Promise.all(
        says.map((say, index) =>
          fs.promises.writeFile(
            path.join(root, `${event}-${index}.cjs`),
            SOURCE(say ?? undefined, say ? 0 : 1, false),
          ),
        ),
      );
    }
    await fs.promises.writeFile(
      path.join(root, 'hooks.json'),
      JSON.stringify({ $schema: pluginSchemaId('hooks', '1.1.0'), hooks }),
    );
  }

  const context = (text: string) => ({ additional_context: text });

  it('add text to a message, all of them', async () => {
    await writePortable('notes', { UserPromptSubmit: [context('One.'), context('Two.')] });
    await writePlugin('own', { say: { systemMessage: 'x' } });
    await load();
    await expect(check('Hello')).resolves.toEqual({
      ok: true,
      context: [
        { plugin: 'My notes', text: 'One.' },
        { plugin: 'My notes', text: 'Two.' },
      ],
    });
    expect(await seen()).toContainEqual({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'chat-1',
      cwd: '/mnt/data',
      prompt: 'Hello',
    });
  });

  it('refuse a message, also where another handler fails', async () => {
    await writePortable('guard', {
      UserPromptSubmit: [null, { decision: 'deny', reason: 'No codenames.' }],
    });
    await load();
    await expect(check('Aurora')).resolves.toEqual({
      ok: false,
      code: 'prompt_refused',
      plugin: 'My guard',
      reason: 'No codenames.',
    });
  });

  it('that fail stop the message, and it can be sent all the same', async () => {
    await writePortable('broken', { UserPromptSubmit: [null, context('Never seen.')] });
    await load();
    await expect(check('Hello')).resolves.toMatchObject({
      ok: false,
      code: 'prompt_check_failed',
      plugin: 'My broken',
      canSend: true,
    });
  });

  it('hear of a chat only when it starts', async () => {
    await writePortable('style', { SessionStart: [context('Be short.'), null] });
    await load();
    expect(getSubmissionPlugins()).toBeUndefined();
    const start = (due: boolean) =>
      startDeploymentPluginSession({ sessionId: 'chat-1', isDue: async () => due });
    await expect(start(false)).resolves.toEqual([]);
    await expect(start(true)).resolves.toEqual([{ plugin: 'My style', text: 'Be short.' }]);
    expect(await seen()).toEqual([
      { hook_event_name: 'SessionStart', session_id: 'chat-1', cwd: '/mnt/data' },
      { hook_event_name: 'SessionStart', session_id: 'chat-1', cwd: '/mnt/data' },
    ]);
  });

  it('without that hook ask nobody whether the chat starts', async () => {
    await writePortable('notes', { UserPromptSubmit: [context('One.')] });
    await load();
    const isDue = jest.fn(async () => true);
    await expect(startDeploymentPluginSession({ sessionId: 'chat-1', isDue })).resolves.toEqual([]);
    expect(isDue).not.toHaveBeenCalled();
    expect(startsDeploymentPluginSessions()).toBe(false);
  });
});
