import { createHmac, createCipheriv, createDecipheriv, timingSafeEqual } from 'crypto';
import type { MCPConnectionTarget, MCPOptions } from '../types';
import type { MCPAppScope, MCPAppScopeCheck } from './scope';
import { getMCPAppToolsPublicationGeneration } from '../toolsChanged';

const UNSCOPED = 'v1.';
const SCOPED = 'v2.';
/** Says where the App was opened, before the scope if there is one. */
const TRACED = 'v3.';
const ALL_TOOLS = '*';
/** 96 bits per entry keeps a binding short; the full digest still covers the whole scope. */
const TAG_LENGTH = 16;
const BINDING_KEY_DOMAIN = 'librechat:mcp-app:server-binding:v1';
const ORIGIN_KEY_DOMAIN = 'librechat:mcp-app:origin:v1';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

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

/** The agent and the chat that opened an App. */
export interface MCPAppOrigin {
  agentId?: string;
  conversationId?: string;
}

export interface MCPAppBindingCodec {
  /** An origin limits nothing. It is only for the rules about the tools that the App calls. */
  create(subject: MCPAppBindingSubject, scope?: MCPAppScope, origin?: MCPAppOrigin): string;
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
  /** The origin a binding carries for this person. Like the scope, it counts only after `verify`. */
  readOrigin(binding: string, userId: string): MCPAppOrigin | undefined;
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
    readOrigin(binding, userId) {
      for (const codec of codecs) {
        const origin = codec.readOrigin(binding, userId);
        if (origin) return origin;
      }
      return undefined;
    },
  };
}

/** Hides the ids from whoever sees the chat later, and lets nobody else read them back. */
function createOriginSeal(secret: string) {
  const derive = (use: string) =>
    createHmac('sha256', secret).update(`${ORIGIN_KEY_DOMAIN}:${use}`).digest();
  const key = derive('key');
  const ivKey = derive('iv');
  return {
    seal({ agentId, conversationId }: MCPAppOrigin, userId: string): string {
      const text = JSON.stringify([agentId ?? null, conversationId ?? null]);
      /** Taken from the content, so that the same App in the same chat has the same binding. */
      const iv = createHmac('sha256', ivKey)
        .update(JSON.stringify([userId, text]))
        .digest()
        .subarray(0, IV_LENGTH);
      const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(userId));
      const sealed = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64url');
    },
    open(value: string, userId: string): MCPAppOrigin | undefined {
      const bytes = Buffer.from(value, 'base64url');
      const start = IV_LENGTH + AUTH_TAG_LENGTH;
      if (bytes.length <= start) return undefined;
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, IV_LENGTH), {
        authTagLength: AUTH_TAG_LENGTH,
      })
        .setAAD(Buffer.from(userId))
        .setAuthTag(bytes.subarray(IV_LENGTH, start));
      try {
        const text = Buffer.concat([decipher.update(bytes.subarray(start)), decipher.final()]);
        const [agentId, conversationId]: (string | null)[] = JSON.parse(text.toString('utf8'));
        return { agentId: agentId ?? undefined, conversationId: conversationId ?? undefined };
      } catch {
        return undefined;
      }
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

/** What a binding carries besides its digest, as it is written there. */
interface Parts {
  scope?: string;
  origin?: string;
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
  const origins = createOriginSeal(secret);
  const digest = (subject: MCPAppBindingSubject, { scope, origin }: Parts = {}): string => {
    const payload = JSON.stringify({
      userId: subject.userId,
      tenantId: subject.tenantId ?? null,
      serverName: subject.serverName,
      connectionOwner: subject.connectionTarget.connectionOwner,
      configGeneration: getMCPAppToolsPublicationGeneration(subject.connectionTarget.serverConfig),
      runtimeTarget: subject.runtimeTarget,
      scope,
      origin,
    });
    return createHmac('sha256', key).update(payload).digest('base64url');
  };
  const seal = (subject: MCPAppBindingSubject, parts: Parts): string => {
    const { scope, origin } = parts;
    const own = digest(subject, parts);
    if (origin !== undefined) return `${TRACED}${[origin, scope, own].filter(Boolean).join('.')}`;
    return scope === undefined ? `${UNSCOPED}${own}` : `${SCOPED}${scope}.${own}`;
  };
  const read = (binding: string): Parts => {
    const isTraced = binding.startsWith(TRACED);
    if (!isTraced && !binding.startsWith(SCOPED)) return {};
    const parts = binding.split('.').slice(1, -1);
    const origin = isTraced ? parts.shift() : undefined;
    return { origin, scope: isTraced && parts.length === 0 ? undefined : parts.join('.') };
  };

  return {
    create: (subject, scope, origin) =>
      seal(subject, {
        scope: scope && encodeScope(scope),
        origin:
          origin?.agentId || origin?.conversationId
            ? origins.seal(origin, subject.userId)
            : undefined,
      }),
    verify(binding, subject) {
      const actual = Buffer.from(binding);
      return getForms(subject).some((form) => {
        const expected = Buffer.from(seal(form, read(binding)));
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
      const { scope } = read(binding);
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
    readOrigin(binding, userId) {
      const { origin } = read(binding);
      return origin === undefined ? undefined : origins.open(origin, userId);
    },
  };
}
