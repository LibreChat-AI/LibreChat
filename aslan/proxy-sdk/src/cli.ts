#!/usr/bin/env node

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAcquisitionPlan, ProvisioningClient, ProvisioningError } from './index.js';
import type { FetchImpl, ResourceProvider, ResponseEnvelope, Selection } from './index.js';

const COMMANDS = [
  'providers',
  'discover',
  'options',
  'resources',
  'operation',
  'events',
  'plan',
] as const;

type Command = (typeof COMMANDS)[number];

const FLAGS: Record<Command, readonly string[]> = {
  providers: [],
  discover: ['provider', 'field', 'selection'],
  options: ['provider', 'selection'],
  resources: ['persona'],
  operation: ['persona', 'operation'],
  events: ['persona', 'resource'],
  plan: ['provider', 'persona', 'selection', 'key'],
};

const HELP = `provision - read-only provisioning discovery and offline planning

Usage:
  provision providers [--json]
  provision discover --provider PROVIDER --field FIELD --selection JSON [--json]
  provision options --provider PROVIDER --selection JSON [--json]
  provision resources --persona ID [--json]
  provision operation --persona ID --operation ID [--json]
  provision events --persona ID --resource ID [--json]
  provision plan --provider PROVIDER --persona ID --selection JSON --key KEY [--json]
  provision --help

Commands:
  providers   List resource providers (GET /tools/providers).
  discover    Discover canonical values for one field and selection.
  options     Check options for an exact selection.
  resources   List resources owned by a persona.
  operation   Read one persona-scoped provisioning operation.
  events      Read events for one persona-scoped resource.
  plan        Return an exact acquisition plan locally; performs no network I/O.

Options:
  --provider   byteful, oxylabs, or decodo.
  --field      Discovery field, such as cities.
  --selection  JSON object containing the explicit selection.
  --persona    Existing persona ID used for owner-scoped reads or planning.
  --operation  Operation ID to read.
  --resource   Resource ID whose events are read.
  --key        Caller-supplied stable idempotency key; never generated.
  --json       Explicitly select JSON output. Command output is always JSON.
  -h, --help   Show this help without reading configuration or making requests.

Environment (required for network commands, not plan):
  PROVISIONING_BASE_URL       Absolute HTTP(S) provisioning service URL.
  PROVISIONING_READER_TOKEN  Reader credential sent as a bearer token.

Safety boundary:
  This CLI is read-only and plan only. It exposes no acquisition, reconciliation,
  lifecycle, binding, or cleanup operation. Acquisition stays native: use the
  native acquire_proxy tool and its approval flow. The plan command never sends
  a request and does not acquire anything.

Output and exits:
  Successful command results are JSON on stdout. Diagnostics are JSON on stderr.
  Exit 0 means success, 1 means a service/request failure, and 2 means invalid
  usage, configuration, or plan input. There are no interactive prompts.
`;

interface Output {
  write(text: string): unknown;
}

export interface CliDependencies {
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: Output;
  readonly stderr?: Output;
  readonly fetchImpl?: FetchImpl;
}

function isCommand(value: string): value is Command {
  return (COMMANDS as readonly string[]).includes(value);
}

function parseFlags(command: Command, args: readonly string[]): Map<string, string> {
  const flags = new Map<string, string>();
  const allowed = FLAGS[command];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      if (flags.has('json')) {
        throw new ProvisioningError('invalid_usage', '--json may be provided only once.');
      }
      flags.set('json', 'true');
      continue;
    }
    if (arg == null || !arg.startsWith('--')) {
      throw new ProvisioningError('invalid_usage', 'Unexpected positional argument. Use --help.');
    }

    const name = arg.slice(2);
    if (!allowed.includes(name)) {
      throw new ProvisioningError('invalid_usage', 'Unrecognized option. Use --help.');
    }
    if (flags.has(name)) {
      throw new ProvisioningError('invalid_usage', `--${name} may be provided only once.`);
    }

    const value = args[index + 1];
    if (value == null || value.startsWith('--')) {
      throw new ProvisioningError('invalid_usage', `--${name} requires a value.`);
    }
    flags.set(name, value);
    index += 1;
  }

  return flags;
}

function requiredFlag(flags: Map<string, string>, name: string): string {
  const value = flags.get(name);
  if (value == null || value.trim() === '') {
    throw new ProvisioningError('invalid_usage', `--${name} is required.`);
  }
  return value;
}

function provider(value: string): ResourceProvider {
  if (value !== 'byteful' && value !== 'oxylabs' && value !== 'decodo') {
    throw new ProvisioningError('invalid_usage', '--provider must be byteful, oxylabs, or decodo.');
  }
  return value;
}

function selection(value: string): Selection {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new ProvisioningError('invalid_usage', '--selection must be a valid JSON object.');
  }
  if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ProvisioningError('invalid_usage', '--selection must be a JSON object.');
  }
  return parsed as Selection;
}

function makeClient(dependencies: CliDependencies): ProvisioningClient {
  const env = dependencies.env ?? process.env;
  const baseURL = env.PROVISIONING_BASE_URL;
  const token = env.PROVISIONING_READER_TOKEN;
  if (baseURL == null || baseURL.trim() === '' || token == null || token.trim() === '') {
    throw new ProvisioningError(
      'invalid_config',
      'Set PROVISIONING_BASE_URL and PROVISIONING_READER_TOKEN for network commands.',
    );
  }
  return new ProvisioningClient({
    baseURL,
    token,
    ...(dependencies.fetchImpl == null ? {} : { fetchImpl: dependencies.fetchImpl }),
  });
}

function writeJSON(output: Output, value: unknown): void {
  output.write(`${JSON.stringify(value, null, 2)}\n`);
}

export async function runCli(
  args: readonly string[],
  dependencies: CliDependencies = {},
): Promise<number> {
  const stdout = dependencies.stdout ?? process.stdout;
  const stderr = dependencies.stderr ?? process.stderr;

  try {
    if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
      stdout.write(HELP);
      return 0;
    }

    const name = args[0];
    if (name == null) {
      throw new ProvisioningError('invalid_usage', 'A command is required. Use --help.');
    }
    if (!isCommand(name)) {
      throw new ProvisioningError('invalid_usage', 'Unknown command. Use --help.');
    }

    const flags = parseFlags(name, args.slice(1));
    if (name === 'plan') {
      const plan = createAcquisitionPlan({
        personaId: requiredFlag(flags, 'persona'),
        resourceProvider: provider(requiredFlag(flags, 'provider')),
        selection: selection(requiredFlag(flags, 'selection')),
        idempotencyKey: requiredFlag(flags, 'key'),
      });
      writeJSON(stdout, plan);
      return 0;
    }

    const client = makeClient(dependencies);
    let result: ResponseEnvelope;
    switch (name) {
      case 'providers':
        result = await client.providers();
        break;
      case 'discover':
        result = await client.discover(
          requiredFlag(flags, 'field'),
          selection(requiredFlag(flags, 'selection')),
          provider(requiredFlag(flags, 'provider')),
        );
        break;
      case 'options':
        result = await client.options(
          selection(requiredFlag(flags, 'selection')),
          provider(requiredFlag(flags, 'provider')),
        );
        break;
      case 'resources':
        result = await client.resources(requiredFlag(flags, 'persona'));
        break;
      case 'operation':
        result = await client.operation(
          requiredFlag(flags, 'persona'),
          requiredFlag(flags, 'operation'),
        );
        break;
      case 'events':
        result = await client.events(
          requiredFlag(flags, 'persona'),
          requiredFlag(flags, 'resource'),
        );
        break;
    }

    if (!result.ok) {
      writeJSON(stderr, { error: result.error });
      return 1;
    }
    writeJSON(stdout, result);
    return 0;
  } catch (error) {
    const safeError =
      error instanceof ProvisioningError
        ? error.toJSON()
        : { code: 'cli_error', message: 'The command could not be completed.' };
    writeJSON(stderr, { error: safeError });
    return error instanceof ProvisioningError ? 2 : 1;
  }
}

function isEntrypoint(): boolean {
  const script = process.argv[1];
  if (script == null) {
    return false;
  }
  try {
    return realpathSync(resolve(script)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  process.exitCode = await runCli(process.argv.slice(2));
}
