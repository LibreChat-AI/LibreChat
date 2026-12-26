import yaml from 'js-yaml';
import { constants } from 'node:fs';
import { parseArgs } from 'node:util';
import { access, copyFile, readFile, writeFile } from 'node:fs/promises';
import {
  AgentCapabilities,
  configSchema,
  Constants,
  setPiiRegexProgramSizer,
} from 'librechat-data-provider';
import type { AccessLimit, AgentSettings, Sessions, SetupChoices, WrittenConfig } from './plan';
import type { CheckDependencies, CheckResult } from './check';
import {
  ACCESS_LIMITS,
  findPlane,
  missingCapabilities,
  planCapabilities,
  planSessions,
  readLimit,
  replacedAddress,
} from './plan';
import {
  ConfigEditError,
  describeChange,
  editCapabilities,
  editSessions,
  renderAgents,
} from './edit';
import { getPiiRegexProgramSize } from '~/protection/programSize';
import { checkConfigPolicyLinks } from '~/app/interface';
import { checkSetup, normalizeBaseURL } from './check';
import { normalizeInstance } from '../setup/instance';
import { checkConfigTheme } from '~/app/theme';

export const CODE_SETUP_USAGE: string = [
  'Usage: npm run setup-code -- [options]',
  '',
  'Lets people connect their own computers to LibreChat with @librechat/code.',
  'Asks a few questions, shows the change to librechat.yaml, and writes it after a yes.',
  '',
  'Options:',
  '  --check                Only check. Changes nothing; exits with 1 when something is missing.',
  '  --code-api <address>   Address of Code API, such as https://code.example.com/v1',
  '  --instance <address>   Address people open LibreChat at, such as https://chat.example.com',
  '  --browser <on|off>     Whether people can approve a computer in the browser (default: on)',
  '  --limit <level>        The most a computer may do: look, edit, or run',
  '  --yes                  Write without asking',
  '  -h, --help             Show this help',
  '',
  'With Docker: docker compose exec api npm --prefix /app run setup-code',
].join('\n');

const LIMITS: Record<AccessLimit, string> = {
  look: 'Look: read files',
  edit: 'Edit: also change files',
  run: 'Edit and run: also run commands, including with full access',
};

export interface CodeSetupDependencies extends CheckDependencies {
  /** Where librechat.yaml is: a path, or an address LibreChat downloads it from. */
  configPath: string;
  interactive: boolean;
  /** LibreChat's public address from its environment, offered as the answer. */
  publicURL?: string;
  ask: (question: string) => Promise<string>;
  write: (message: string) => void;
}

interface Flags {
  check?: boolean;
  'code-api'?: string;
  instance?: string;
  browser?: string;
  limit?: string;
  yes?: boolean;
  help?: boolean;
}

/** A mistake in how the command was called, or an answer it cannot use. */
class SetupInputError extends Error {}

type Loaded =
  | { state: 'ready'; source: string; agents?: AgentSettings; remote: boolean }
  | { state: 'missing' }
  | { state: 'unreadable' }
  | { state: 'invalid'; places: string[] };

function parseFlags(argv: string[]): Flags {
  try {
    return parseArgs({
      args: argv,
      options: {
        check: { type: 'boolean' },
        'code-api': { type: 'string' },
        instance: { type: 'string' },
        browser: { type: 'string' },
        limit: { type: 'string' },
        yes: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }).values;
  } catch (error) {
    throw new SetupInputError(error instanceof Error ? error.message : 'Unknown option');
  }
}

function isRemote(path: string): boolean {
  return /^https?:\/\//.test(path);
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error != null && 'code' in error && error.code === 'ENOENT';
}

/** Places only: a schema message can repeat a value from the file. */
function validate(source: string): { agents?: AgentSettings; places: string[] } {
  let raw: unknown;
  try {
    raw = yaml.load(source);
  } catch {
    return { places: ['the file is not valid YAML'] };
  }
  setPiiRegexProgramSizer(getPiiRegexProgramSize);
  const { config } = checkConfigPolicyLinks(checkConfigTheme(raw).config);
  const result = configSchema.strict().safeParse(config);
  if (!result.success) {
    const places = result.error.issues.map(({ path }) => path.map(String).join('.') || 'top level');
    return { places: [...new Set(places)] };
  }
  const written = raw as WrittenConfig;
  return { agents: written.endpoints?.agents, places: [] };
}

async function readSource(path: string, deps: CodeSetupDependencies): Promise<string> {
  if (!isRemote(path)) return readFile(path, 'utf8');
  const response = await (deps.fetchImpl ?? fetch)(path, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error('unavailable');
  return response.text();
}

async function load(deps: CodeSetupDependencies): Promise<Loaded> {
  let source: string;
  try {
    source = await readSource(deps.configPath, deps);
  } catch (error) {
    return { state: isMissing(error) ? 'missing' : 'unreadable' };
  }
  const { agents, places } = validate(source);
  if (places.length > 0) return { state: 'invalid', places };
  return { state: 'ready', source, agents, remote: isRemote(deps.configPath) };
}

function report(results: CheckResult[], write: CodeSetupDependencies['write']): boolean {
  for (const { ok, optional, message, fix } of results) {
    const mark = optional ? 'NOTE   ' : 'TO DO  ';
    write(`${ok ? 'ok     ' : mark}${message}`);
    for (const line of fix ?? []) write(`         ${line}`);
  }
  return results.every(({ ok, optional }) => ok || optional);
}

async function answer<T>(
  deps: CodeSetupDependencies,
  question: string,
  parse: (value: string) => T | undefined,
  problem: string,
  current?: string,
): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const hint = current == null ? '' : ` [${current}]`;
    const value = (await deps.ask(`${question}${hint}`)).trim() || current || '';
    const parsed = parse(value);
    if (parsed !== undefined) return parsed;
    deps.write(problem);
  }
  throw new SetupInputError(problem);
}

function parseLimit(value: string): AccessLimit | undefined {
  return ACCESS_LIMITS.find((limit, index) => value === limit || value === String(index + 1));
}

function parseSwitch(value: string): boolean | undefined {
  if (/^(on|y|yes)$/i.test(value)) return true;
  return /^(off|n|no)$/i.test(value) ? false : undefined;
}

const PROBLEMS = {
  codeApi: 'The Code API address must start with https://, or http:// on this same machine.',
  instance: "LibreChat's address must start with https://, or http:// on this same machine.",
  browser: 'Answer yes or no.',
  browserFlag: '--browser must be on or off.',
  limit: 'The limit must be look, edit, or run.',
};

function required<T>(value: T | undefined, problem: string): T {
  if (value === undefined) throw new SetupInputError(problem);
  return value;
}

async function choose(
  flags: Flags,
  sessions: Sessions | undefined,
  deps: CodeSetupDependencies,
): Promise<SetupChoices> {
  const plane = findPlane(sessions);
  const setup = sessions?.principalWorkers?.browserSetup;
  const asks = deps.interactive && flags.yes !== true;

  let baseURL = flags['code-api'] ?? plane?.baseURL;
  if (flags['code-api'] == null && asks) {
    baseURL = await answer(
      deps,
      'What is the address of Code API? It usually ends in /v1.',
      normalizeBaseURL,
      PROBLEMS.codeApi,
      plane?.baseURL,
    );
  }
  if (baseURL == null) throw new SetupInputError('Add the address of Code API with --code-api.');
  baseURL = required(normalizeBaseURL(baseURL), PROBLEMS.codeApi);

  let browser =
    flags.browser == null ? undefined : required(parseSwitch(flags.browser), PROBLEMS.browserFlag);
  if (flags.browser == null && flags.instance != null) browser = true;
  if (flags.browser == null && flags.instance == null && asks) {
    browser = await answer(
      deps,
      'May people approve their computer in the browser? Without it they copy a code by hand.',
      parseSwitch,
      PROBLEMS.browser,
      setup?.enabled === false ? 'no' : 'yes',
    );
  }
  let browserSetup: SetupChoices['browserSetup'];
  if (browser === false) browserSetup = { enabled: false };
  if (browser === true) {
    const known = setup?.instance ?? deps.publicURL;
    const value = flags.instance ?? known;
    const instance =
      flags.instance == null && asks
        ? await answer(
            deps,
            'What address do people open LibreChat at?',
            normalizeInstance,
            PROBLEMS.instance,
            known,
          )
        : required(value == null ? undefined : normalizeInstance(value), PROBLEMS.instance);
    browserSetup = { enabled: true, instance };
  }

  let limit = flags.limit == null ? undefined : required(parseLimit(flags.limit), PROBLEMS.limit);
  if (flags.limit == null && asks) {
    ACCESS_LIMITS.forEach((level, index) => deps.write(`  ${index + 1}  ${LIMITS[level]}`));
    limit = await answer(
      deps,
      "What is the most LibreChat may do on people's computers? Each person can choose less.",
      parseLimit,
      PROBLEMS.limit,
      readLimit(plane),
    );
  }
  return { baseURL, browserSetup, limit };
}

function paste(block: string, write: CodeSetupDependencies['write']): void {
  write('');
  write(block);
  write('');
}

/** Why the change is only shown, in words that end by introducing it. */
async function whyNotWritable(
  ready: Extract<Loaded, { state: 'ready' }> | undefined,
  { configPath, container }: CodeSetupDependencies,
): Promise<string | undefined> {
  if (ready == null) {
    return container
      ? /** A file made here would be lost with the container. */
        'There is no librechat.yaml in this container. Save this next to your compose file and mount it at /app/librechat.yaml:'
      : undefined;
  }
  if (ready.remote) {
    return 'LibreChat downloads librechat.yaml, so change it where it is kept. Set this in it:';
  }
  try {
    await access(configPath, constants.W_OK);
    return undefined;
  } catch {
    return 'This account may not change librechat.yaml. Set this in it yourself:';
  }
}

/** Writes in place, since librechat.yaml is often a single file mounted into a container. */
async function save(path: string, before: string, after: string): Promise<string | undefined> {
  if ((await readFile(path, 'utf8')) !== before) {
    throw new SetupInputError('librechat.yaml changed in the meantime. Run this again.');
  }
  const backup = `${path}.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
  try {
    await copyFile(path, backup);
  } catch {
    return undefined;
  }
  try {
    await writeFile(path, after);
  } catch (error) {
    await writeFile(path, before).catch(() => undefined);
    throw error;
  }
  return backup;
}

/** Checks the setup as it will be, so the admin sees what is left on LibreChat and Code API. */
async function finish(source: string, deps: CodeSetupDependencies): Promise<number> {
  const { agents } = validate(source);
  deps.write('');
  return report(await checkSetup(agents, deps), deps.write) ? 0 : 1;
}

async function change(flags: Flags, loaded: Loaded, deps: CodeSetupDependencies): Promise<number> {
  const { write } = deps;
  const ready = loaded.state === 'ready' ? loaded : undefined;
  const source = ready?.source ?? `version: ${Constants.CONFIG_VERSION}\n`;
  const written = ready?.agents;
  const sessions = written?.statefulCodeSessions;
  const choices = await choose(flags, sessions, deps);
  const next = planSessions(sessions, choices);
  const added = missingCapabilities(written?.capabilities);
  const capabilities = planCapabilities(written?.capabilities);
  const block = renderAgents({
    ...(added.length > 0 && { capabilities }),
    statefulCodeSessions: next,
  });
  let result: string;
  try {
    result = editCapabilities(editSessions(source, next), capabilities, added);
  } catch (error) {
    if (!(error instanceof ConfigEditError)) throw error;
    write(`librechat.yaml cannot be changed safely: ${error.message}. Set this in it yourself:`);
    paste(block, write);
    return 1;
  }
  const { places } = validate(result);
  if (places.length > 0) {
    write(`These settings are not valid together: ${places.join(', ')}. Nothing was changed.`);
    return 1;
  }
  if (ready != null && result === source) {
    write('librechat.yaml already has these settings.');
    return finish(result, deps);
  }
  const reason = await whyNotWritable(ready, deps);
  if (reason != null) {
    write(reason);
    paste(ready == null ? result : block, write);
    await finish(result, deps);
    return 1;
  }
  write(ready == null ? `New file ${deps.configPath}:` : `Change to ${deps.configPath}:`);
  write('');
  for (const line of describeChange(ready == null ? '' : source, result)) write(line);
  write('');
  if (added.includes(AgentCapabilities.stateful_code_sessions)) {
    write('This also lets agents keep a workspace between messages (stateful_code_sessions),');
    write('which connected computers need. LibreChat still marks it as experimental.');
    write('');
  }
  const replaced = replacedAddress(sessions, choices.baseURL);
  if (replaced != null) {
    write(`People have to remove computers they connected through ${replaced} before this change,`);
    write('and connect them again after it.');
    write('');
  }
  const approved =
    flags.yes === true ||
    (deps.interactive && parseSwitch((await deps.ask('Write this change? (yes/no)')).trim()));
  if (approved !== true) {
    write(
      deps.interactive ? 'Nothing was changed.' : 'Nothing was changed. Add --yes to write it.',
    );
    return 1;
  }
  if (ready == null) {
    await writeFile(deps.configPath, result, { flag: 'wx', mode: 0o600 });
    write('Written.');
  } else {
    const backup = await save(deps.configPath, source, result);
    if (backup == null) {
      write('A backup could not be made next to librechat.yaml, so nothing was changed.');
      return 1;
    }
    write(`Written. The old file is ${backup}${deps.container ? ' in this container' : ''}`);
  }
  write('Restart LibreChat to use it.');
  return finish(result, deps);
}

/**
 * Operator entry point that lets people connect their own computers: checks LibreChat and Code API,
 * and writes the settings to librechat.yaml. Never prints the value of a secret.
 */
export async function runCodeSetupCommand(
  argv: string[],
  deps: CodeSetupDependencies,
): Promise<number> {
  const { write } = deps;
  try {
    const flags = parseFlags(argv);
    if (flags.help === true) {
      write(CODE_SETUP_USAGE);
      return 0;
    }
    const loaded = await load(deps);
    if (loaded.state === 'unreadable') {
      write('librechat.yaml cannot be read. Check CONFIG_PATH and the permissions of the file.');
      return 1;
    }
    if (loaded.state === 'invalid') {
      write('librechat.yaml has mistakes that stop LibreChat from using it. Correct these first:');
      for (const place of loaded.places) write(`  ${place}`);
      return 1;
    }
    if (flags.check !== true) return await change(flags, loaded, deps);
    const agents = loaded.state === 'ready' ? loaded.agents : undefined;
    const ok = report(await checkSetup(agents, deps), write);
    write('');
    write(
      ok ? 'People can connect their computers.' : 'Not ready yet. See the lines marked TO DO.',
    );
    return ok ? 0 : 1;
  } catch (error) {
    if (error instanceof SetupInputError) {
      write(error.message);
      return 2;
    }
    write('Setup stopped: librechat.yaml could not be written.');
    return 1;
  }
}
