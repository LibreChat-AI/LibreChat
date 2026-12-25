import { extractEnvVariable } from 'librechat-data-provider';
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { StdioServerParameters } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { IUser } from '@librechat/data-schemas';
import type { MCPOptions, StdioOptions } from './types';
import type { RequestBody } from '~/types';
import { ALLOWED_BODY_FIELDS, isPluginSourced, processMCPEnv } from '~/utils/env';
import { GRAPH_TOKEN_PLACEHOLDER, OPENID_TOKEN_FIELDS } from '~/utils/oidc';

/**
 * What the settings of a program ask for by name, as this process has it. Whoever fills the
 * settings in elsewhere gets these and not the finished command.
 */
export interface ProgramValues {
  /** The person's own values, by their name in the server's `customUserVars`. */
  saved?: Record<string, string>;
  /** What the request says of its chat. Unset without a request. */
  body?: Pick<RequestBody, (typeof ALLOWED_BODY_FIELDS)[number] | 'agentId'>;
  /** Every name of the person's sign-in the settings hold; `null` where the person has none. */
  signIn: Record<string, string | null>;
}

/** An MCP server that runs as a program (`type: stdio`), about to be started. */
export interface ProgramStart {
  serverName: string;
  /** For whom it runs. Unset for a program that everyone shares. */
  user?: Partial<IUser>;
  /** What to run, with all settings filled in. */
  server: StdioServerParameters;
  values: ProgramValues;
}

/** Makes the connection to a program that runs somewhere else than in this process. */
export type ProgramStarter = (start: ProgramStart) => Transport;

/** How the program of these settings is started, wherever it runs. */
export const readProgramParameters = (options: StdioOptions): StdioServerParameters => ({
  command: options.command,
  args: options.args,
  // workaround bug of mcp sdk that can't pass env:
  // https://github.com/modelcontextprotocol/typescript-sdk/issues/216
  env: { ...getDefaultEnvironment(), ...(options.env ?? {}) },
  ...(options.cwd !== undefined && { cwd: options.cwd }),
});

export function isStdioOptions(options: MCPOptions): options is StdioOptions {
  return 'command' in options;
}

type ProgramSettings = Pick<StdioOptions, 'env' | 'args'> & { source?: string };
type SignInUser = Parameters<typeof processMCPEnv>[0]['user'];

const NAME = /\{\{([^{}]+)\}\}/g;
const USER_PREFIX = 'LIBRECHAT_USER_';
const GRAPH_NAME = GRAPH_TOKEN_PLACEHOLDER.slice(2, -2);
const SIGN_IN_NAMES: ReadonlySet<string> = new Set([
  ...OPENID_TOKEN_FIELDS.map((field) => `LIBRECHAT_OPENID_${field}`),
  'LIBRECHAT_OPENID_TOKEN',
  GRAPH_NAME,
]);

const textsOf = ({ env, args }: ProgramSettings): string[] => [
  ...Object.values(env ?? {}),
  ...(args ?? []),
];

/** Every `{{name}}` in the settings, also one that a variable of this process holds. */
function readNames(settings: ProgramSettings): Set<string> {
  /** A plugin's settings are used as they are written. */
  if (isPluginSourced(settings)) return new Set();
  const names = textsOf(settings).flatMap((text) =>
    [...extractEnvVariable(text).matchAll(NAME)].map(([, name]) => name),
  );
  return new Set(names);
}

/** The names of the person's sign-in that the settings of a program hold. */
export const readSignInNames = (settings: ProgramSettings): string[] =>
  [...readNames(settings)].filter((name) => SIGN_IN_NAMES.has(name));

/** Whether the settings name something of the person's account. */
export const namesAccount = (settings: ProgramSettings): boolean =>
  [...readNames(settings)].some((name) => name.startsWith(USER_PREFIX));

/** The token for Microsoft Graph, which was put into a copy of the settings before the rest. */
function readGraphToken(declared: ProgramSettings, prepared: ProgramSettings): string | null {
  const filled = textsOf(prepared);
  for (const [index, text] of textsOf(declared).entries()) {
    const parts = text.split(GRAPH_TOKEN_PLACEHOLDER);
    const result = filled[index];
    if (parts.length < 2 || result == null || result === text) continue;
    const length = (result.length - parts.join('').length) / (parts.length - 1);
    return result.slice(parts[0].length, parts[0].length + length);
  }
  return null;
}

/** By the rules for every other server, so one that is too old raises the same error. */
function readSignInValue(name: string, user: SignInUser): string | null {
  const placeholder = `{{${name}}}`;
  const options: StdioOptions = { type: 'stdio', command: name, args: [placeholder] };
  const filled = processMCPEnv({ options, user });
  const value = 'args' in filled ? filled.args?.[0] : undefined;
  return value == null || value === placeholder ? null : value;
}

/** What the program needs besides its settings. Nothing that they do not name is in it. */
export function readProgramValues({
  declared,
  prepared,
  user,
  body,
  customUserVars,
}: {
  /** The server's settings as they are written. */
  declared: StdioOptions;
  /** The same with the token for Microsoft Graph in its place. */
  prepared: StdioOptions;
  user?: SignInUser;
  body?: RequestBody;
  customUserVars?: Record<string, string>;
}): ProgramValues {
  const names = readNames(declared);
  const saved = Object.entries(customUserVars ?? {}).filter(
    ([name]) => names.has(name) && name in (declared.customUserVars ?? {}),
  );
  const signIn = readSignInNames(declared).map((name): [string, string | null] => [
    name,
    name === GRAPH_NAME ? readGraphToken(declared, prepared) : readSignInValue(name, user),
  ]);
  const fields = [...ALLOWED_BODY_FIELDS].filter((field) =>
    names.has(`LIBRECHAT_BODY_${field.toUpperCase()}`),
  );
  return {
    ...(saved.length > 0 && { saved: Object.fromEntries(saved) }),
    ...(body && {
      body: {
        ...Object.fromEntries(fields.map((field) => [field, body[field]])),
        ...(names.has('LIBRECHAT_AGENT_ID') && { agentId: body.agentId }),
      },
    }),
    signIn: Object.fromEntries(signIn),
  };
}

/** Fills in the settings with values that another process sent, by the rules that apply here. */
export function fillProgram(
  declared: StdioOptions,
  { saved, body, signIn }: ProgramValues,
  user?: SignInUser,
): StdioOptions {
  const given = Object.entries(signIn);
  const filled = processMCPEnv({
    user,
    body,
    options: declared,
    customUserVars: saved,
    beforeCredentialResolution: (text) =>
      given.reduce(
        (result, [name, value]) =>
          value == null ? result : result.replaceAll(`{{${name}}}`, () => value),
        text,
      ),
  });
  if (!('command' in filled)) throw new Error('These settings are not those of a program');
  return filled;
}
