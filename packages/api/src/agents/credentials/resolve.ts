import { Tools } from 'librechat-data-provider';
import { logger } from '@librechat/data-schemas';
import { tool } from '@librechat/agents/langchain/tools';
import type { TCustomConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { AgentSecretReader, AgentSecretValues } from './store';
import type { WebSearchAuthResult, WebSearchEnv } from '~/web/web';
import type { SecretAgent } from './slots';
import type { Redactor } from './redact';
import { usesSecret, getOwnField, isSecretField, getSecretOwner, getCredentialSlot } from './slots';
import { getOwnWebSearchFields, loadOwnWebSearchAuth } from '~/web/own';
import { getSafeErrorMetadata } from '~/utils/errors';
import { allowsSecrets } from '../secrets/refusal';
import { AgentCredentialError } from './errors';
import { createRedactor } from './redact';

type ToolFactory = () => Promise<unknown>;

export interface ToolCredentialsParams {
  /** The agent that runs the tool, which in a run of several agents is not always the first. */
  agent?: SecretAgent | null;
  userId: string;
  config?: Pick<AppConfig, 'endpoints'> | null;
  readAgentSecret: AgentSecretReader;
  env: WebSearchEnv;
}

export interface ToolCredentials {
  /** Whether the tool uses secrets of the agent. Without that, nothing here changes the tool. */
  has: (toolName: string) => boolean;
  /** The agent's secrets for a built-in tool, or nothing where it uses none. */
  values: (toolName: string, authFields: string[]) => Promise<AgentSecretValues | undefined>;
  /** The same, or what `loadDefault` finds where the tool uses none. */
  load: <T extends object>(
    toolName: string,
    authFields: string[],
    loadDefault: () => Promise<T>,
  ) => Promise<AgentSecretValues | T>;
  /** Web search with the agent's secrets alone. Only for an agent that uses one for it. */
  webSearch: (config: TCustomConfig['webSearch']) => Promise<WebSearchAuthResult>;
  /** Removes the agent's secrets from what a tool hands out while it still runs. */
  redactArguments: <A extends unknown[]>(
    toolName: string,
    callback: ((...args: A) => void) | undefined,
  ) => ((...args: A) => void) | undefined;
  /**
   * Wraps the factories of the tools that use a secret. One whose value is missing becomes a tool
   * that says so, and the secrets are removed from every result and error.
   */
  guard: <T extends Record<string, ToolFactory>>(factories: T) => T;
}

/** Stands in for a tool that has no key, so that the call fails with the reason. */
function createRefusal(name: string, error: AgentCredentialError): object {
  return tool(
    async () => {
      throw error;
    },
    {
      name,
      description: error.message,
      schema: { type: 'object', properties: {}, additionalProperties: true },
    },
  );
}

/** Tools are run through `_call`, which callbacks and traces see the outcome of. */
function redactTool(instance: unknown, redact: Redactor): unknown {
  if (typeof instance !== 'object' || instance == null) return instance;
  const call: unknown = Reflect.get(instance, '_call');
  if (typeof call !== 'function') throw new Error('Expected a tool');
  const prior: unknown = Reflect.get(instance, 'redact');
  const combined: Redactor =
    typeof prior === 'function' ? (value) => (prior as Redactor)(redact(value)) : redact;
  Object.defineProperty(instance, 'redact', {
    configurable: true,
    writable: true,
    value: combined,
  });
  Object.defineProperty(instance, '_call', {
    configurable: true,
    writable: true,
    value: async (...args: unknown[]) => {
      try {
        return redact(await Reflect.apply(call, instance, args));
      } catch (error) {
        throw redact(error);
      }
    },
  });
  return instance;
}

/**
 * Resolves the secrets that the tools of one agent use. Such a tool takes every field from the
 * agent. It never falls back to a key of the person or of the deployment, whose address or key
 * would otherwise be combined with the agent's.
 */
export function createToolCredentials({
  agent,
  userId,
  config,
  readAgentSecret,
  env,
}: ToolCredentialsParams): ToolCredentials {
  const redactors = new Map<string, Redactor>();
  const has = (toolName: string) => usesSecret(agent, getCredentialSlot(toolName));

  /** The values of the agent. The secret ones are what results are checked for. */
  async function read(
    tool: string,
    isSensitive: (field: string) => boolean,
  ): Promise<AgentSecretValues> {
    if (!allowsSecrets(config ?? undefined)) throw new AgentCredentialError('keys_disabled');
    const agentId = getSecretOwner(agent);
    let values: AgentSecretValues | null;
    try {
      values = agentId ? await readAgentSecret({ agentId, tool }) : null;
    } catch (error) {
      /** What the store says of a failed read stays in the log, and the tool does not run. */
      logger.error('[agentCredentials] A secret could not be read', getSafeErrorMetadata(error));
      throw new AgentCredentialError('key_unreadable');
    }
    if (values == null) throw new AgentCredentialError('key_needed');
    const secrets = Object.entries(values).flatMap(([field, value]) =>
      isSensitive(field) ? [value] : [],
    );
    redactors.set(tool, createRedactor(secrets));
    return values;
  }

  async function values(
    toolName: string,
    authFields: string[],
  ): Promise<AgentSecretValues | undefined> {
    if (!has(toolName) || authFields.length === 0) return undefined;
    const saved = await read(getCredentialSlot(toolName), isSecretField);
    const own = authFields.map((authField) => {
      const field = getOwnField(authField);
      return [field, saved[field]] as const;
    });
    /** The tool would read the deployment's value for one that is missing. */
    if (own.some(([, value]) => !value)) throw new AgentCredentialError('key_needed');
    return Object.fromEntries(own);
  }

  async function webSearch(settings: TCustomConfig['webSearch']): Promise<WebSearchAuthResult> {
    if (!has(Tools.web_search)) throw new Error('This agent uses no secret for web search');
    const plain = new Set(
      getOwnWebSearchFields(settings, env).flatMap(({ name, sensitive }) =>
        sensitive ? [] : [name],
      ),
    );
    const result = await loadOwnWebSearchAuth({
      userId,
      env,
      config: settings,
      values: await read(Tools.web_search, (field) => !plain.has(field)),
    });
    if (result.authenticated) return result;
    const isUnreadable = result.gaps.some(({ reason }) => reason === 'unavailable');
    throw new AgentCredentialError(isUnreadable ? 'key_unreadable' : 'key_needed');
  }

  function guardFactory(name: string, load: ToolFactory): ToolFactory {
    return async () => {
      try {
        const loaded = await load();
        const redact = redactors.get(getCredentialSlot(name));
        if (redact == null) return loaded;
        return Array.isArray(loaded)
          ? loaded.map((entry) => redactTool(entry, redact))
          : redactTool(loaded, redact);
      } catch (error) {
        if (error instanceof AgentCredentialError) return createRefusal(name, error);
        throw error;
      }
    };
  }

  return {
    has,
    values,
    load: async (toolName, authFields, loadDefault) =>
      (await values(toolName, authFields)) ?? loadDefault(),
    webSearch,
    redactArguments: (toolName, callback) => {
      const redact = redactors.get(getCredentialSlot(toolName));
      if (callback == null || redact == null) return callback;
      return (...args) => {
        redact(args);
        callback(...args);
      };
    },
    guard: (factories) => {
      for (const name of Object.keys(factories)) {
        if (has(name)) {
          Object.assign(factories, { [name]: guardFactory(name, factories[name]) });
        }
      }
      return factories;
    },
  };
}
