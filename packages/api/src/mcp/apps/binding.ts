import { createHmac, timingSafeEqual } from 'crypto';
import type { MCPConnectionTarget, MCPOptions } from '../types';
import type { MCPAppScope, MCPAppScopeCheck } from './scope';
import { getMCPAppToolsPublicationGeneration } from '../toolsChanged';

const UNSCOPED = 'v1.';
const SCOPED = 'v2.';
const ALL_TOOLS = '*';
/** 96 bits per entry keeps a binding short; the full digest still covers the whole scope. */
const TAG_LENGTH = 16;
const BINDING_KEY_DOMAIN = 'librechat:mcp-app:server-binding:v1';

export type MCPAppRuntimeTarget =
  | { type: 'stdio'; command: string; args: string[]; cwd: string | null; env: [string, string][] }
  | { type: string; url: string };

export interface MCPAppBindingSubject {
  userId: string;
  tenantId?: string | null;
  serverName: string;
  connectionTarget: MCPConnectionTarget;
  runtimeTarget: MCPAppRuntimeTarget;
}

export interface MCPAppBindingCodec {
  create(subject: MCPAppBindingSubject, scope?: MCPAppScope): string;
  verify(binding: string, subject: MCPAppBindingSubject): boolean;
  /**
   * Tells whether a server is still the same one for this person. Opens nothing, unlike a binding,
   * so it can be stored and shown. Changes with the server's configuration, its address included.
   * One value for each secret, or two for a server with a stored credential: the first is for
   * storing, a stored one may be any of them.
   */
  identify(subject: MCPAppBindingSubject): readonly string[];
  /** The scope a binding carries, or undefined when it carries none. Trust it only after `verify`. */
  readScope(binding: string): MCPAppScopeCheck | undefined;
}

/** Keeps routing identity while excluding live request headers and refreshable credentials. */
export function projectMCPAppRuntimeTarget(config: MCPOptions): MCPAppRuntimeTarget {
  if (config.type === 'stdio') {
    return {
      type: 'stdio',
      command: config.command,
      args: [...config.args],
      cwd: config.cwd ?? null,
      env: Object.entries(config.env ?? {}).sort(([left], [right]) => left.localeCompare(right)),
    };
  }
  return { type: config.type, url: config.url };
}

/**
 * Bindings are stored in chats and identities in people's consents, so one that an earlier secret
 * made stays valid: the first secret makes new ones, all of them are accepted.
 */
export function createMCPAppBindingCodec(...secrets: string[]): MCPAppBindingCodec {
  const codecs = secrets.map(createCodec);
  const [current] = codecs;
  if (!current) {
    throw new Error('AGENT_SIGNING_KEY or JWT_SECRET is required to bind persisted MCP Apps');
  }
  if (codecs.length === 1) return current;
  return {
    create: current.create,
    identify: (subject) => codecs.flatMap((codec) => codec.identify(subject)),
    verify: (binding, subject) => codecs.some((codec) => codec.verify(binding, subject)),
    readScope(binding) {
      const checks = codecs.flatMap((codec) => codec.readScope(binding) ?? []);
      if (checks.length === 0) return undefined;
      return {
        isAgent: (agentId) => checks.some((check) => check.isAgent(agentId)),
        isResource: (uri) => checks.some((check) => check.isResource(uri)),
        hasTool: (name) => checks.some((check) => check.hasTool(name)),
      };
    },
  };
}

/**
 * The server by the marks of its stored credentials, which every process has, and then by the
 * credentials themselves, as bindings and identities were made before there were marks.
 */
function getForms(subject: MCPAppBindingSubject): MCPAppBindingSubject[] {
  const { secretMarks, ...serverConfig } = subject.connectionTarget.serverConfig;
  if (!secretMarks) return [subject];
  return [subject, { ...subject, connectionTarget: { ...subject.connectionTarget, serverConfig } }];
}

function createCodec(secret: string): MCPAppBindingCodec {
  if (!secret) {
    throw new Error('A binding of persisted MCP Apps needs a secret');
  }
  const key = createHmac('sha256', secret).update(BINDING_KEY_DOMAIN).digest();
  /** Hides what the viewer may not otherwise see, such as the names of the agent's other tools. */
  const tag = (kind: 'agent' | 'resource' | 'tool', value: string): string =>
    createHmac('sha256', key)
      .update(JSON.stringify([kind, value]))
      .digest('base64url')
      .slice(0, TAG_LENGTH);
  const encodeScope = ({ agentId, resourceUri, tools }: MCPAppScope): string =>
    [
      tag('agent', agentId),
      tag('resource', resourceUri),
      tools === 'all'
        ? ALL_TOOLS
        : [...new Set(tools.map((name) => tag('tool', name)))].sort().join(','),
    ].join('.');
  const digest = (subject: MCPAppBindingSubject, scope?: string): string => {
    const payload = JSON.stringify({
      userId: subject.userId,
      tenantId: subject.tenantId ?? null,
      serverName: subject.serverName,
      connectionOwner: subject.connectionTarget.connectionOwner,
      configGeneration: getMCPAppToolsPublicationGeneration(subject.connectionTarget.serverConfig),
      runtimeTarget: subject.runtimeTarget,
      scope,
    });
    return createHmac('sha256', key).update(payload).digest('base64url');
  };
  const seal = (subject: MCPAppBindingSubject, scope?: string): string =>
    scope === undefined
      ? `${UNSCOPED}${digest(subject)}`
      : `${SCOPED}${scope}.${digest(subject, scope)}`;
  const getScope = (binding: string): string | undefined =>
    binding.startsWith(SCOPED)
      ? binding.slice(SCOPED.length, Math.max(SCOPED.length, binding.lastIndexOf('.')))
      : undefined;

  return {
    create: (subject, scope) => seal(subject, scope && encodeScope(scope)),
    verify(binding, subject) {
      const actual = Buffer.from(binding);
      return getForms(subject).some((form) => {
        const expected = Buffer.from(seal(form, getScope(binding)));
        return actual.length === expected.length && timingSafeEqual(actual, expected);
      });
    },
    identify: (subject) =>
      getForms(subject).map((form) =>
        createHmac('sha256', key)
          .update(JSON.stringify(['identity', digest(form)]))
          .digest('base64url'),
      ),
    readScope(binding) {
      const scope = getScope(binding);
      if (scope === undefined) {
        return undefined;
      }
      const [agent, resource, tools = ''] = scope.split('.');
      const names = new Set(tools.split(','));
      return {
        isAgent: (agentId) => agent === tag('agent', agentId),
        isResource: (uri) => resource === tag('resource', uri),
        hasTool: (name) => tools === ALL_TOOLS || names.has(tag('tool', name)),
      };
    },
  };
}
