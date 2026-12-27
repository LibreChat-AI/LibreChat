import { logger } from '@librechat/data-schemas';
import { tool } from '@librechat/agents/langchain/tools';
import { AgentCapabilities, Tools, defaultAgentCapabilities } from 'librechat-data-provider';
import type { AgentKeyChoice, AgentToolKeys, TCustomConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { AgentSecretReader, AgentSecretValues } from './store';
import type { WebSearchAuthResult, WebSearchEnv } from '~/web/web';
import type { ToolValueReader } from '~/tools/value';
import type { WebSearchOwner } from '~/web/own';
import type { Redactor } from './redact';
import {
  getOwnField,
  isSecretField,
  getCredentialSlot,
  getPersonalFields,
  getCredentialChoice,
} from './slots';
import { getOwnWebSearchFields, loadOwnWebSearchAuth } from '~/web/own';
import { ToolValueNotFoundError } from '~/tools/value';
import { getSafeErrorMetadata } from '~/utils/errors';
import { AgentCredentialError } from './errors';
import { createRedactor } from './redact';

type ToolFactory = () => Promise<unknown>;

/** Whether agents on this server may have keys of their own. */
export function allowsToolKeys(config?: Pick<AppConfig, 'endpoints'> | null): boolean {
  const capabilities = config?.endpoints?.agents?.capabilities ?? defaultAgentCapabilities;
  return capabilities.includes(AgentCapabilities.tool_keys);
}

export interface ToolCredentialsParams {
  /** The agent that runs the tool, which in a run of several agents is not always the first. */
  agent?: { id?: string; tool_keys?: AgentToolKeys } | null;
  userId: string;
  config?: Pick<AppConfig, 'endpoints'> | null;
  readAgentSecret: AgentSecretReader;
  readUserValue: ToolValueReader;
  env: WebSearchEnv;
}

export interface ToolCredentials {
  /** Whether the agent says whose key this tool uses. Without that, nothing here changes the tool. */
  has: (toolName: string) => boolean;
  /** The chosen key for a built-in tool, or nothing where there is no choice. */
  values: (toolName: string, authFields: string[]) => Promise<AgentSecretValues | undefined>;
  /** The chosen key for a built-in tool, or what `loadDefault` finds where there is no choice. */
  load: <T extends object>(
    toolName: string,
    authFields: string[],
    loadDefault: () => Promise<T>,
  ) => Promise<AgentSecretValues | T>;
  /** Web search with the chosen keys alone. Only for an agent that has a choice for it. */
  webSearch: (config: TCustomConfig['webSearch']) => Promise<WebSearchAuthResult>;
  /** Removes the agent's key from what a tool hands out while it still runs. */
  redactArguments: <A extends unknown[]>(
    toolName: string,
    callback: ((...args: A) => void) | undefined,
  ) => ((...args: A) => void) | undefined;
  /**
   * Wraps the factories of the tools with a choice. A tool that has no key becomes one that says
   * so, and the agent's key is removed from every result and error.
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
 * Resolves whose key each tool of one agent uses. `agent` takes only what an editor saved for this
 * agent, `user` only what the person who runs it saved. Neither falls back to the other or to the
 * deployment's key.
 */
export function createToolCredentials({
  agent,
  userId,
  config,
  readAgentSecret,
  readUserValue,
  env,
}: ToolCredentialsParams): ToolCredentials {
  const redactors = new Map<string, Redactor>();
  const chosen = (toolName: string) =>
    getCredentialChoice(agent?.tool_keys, getCredentialSlot(toolName));

  function requireAllowed(choice: AgentKeyChoice): void {
    if (!allowsToolKeys(config)) throw new AgentCredentialError('keys_disabled', choice);
  }

  /** What the store says of a failed read stays in the log, and the tool does not run. */
  async function read<T>(choice: AgentKeyChoice, load: () => Promise<T>): Promise<T> {
    try {
      return await load();
    } catch (error) {
      if (error instanceof AgentCredentialError) throw error;
      logger.error('[agentCredentials] A key could not be read', getSafeErrorMetadata(error));
      throw new AgentCredentialError('key_unreadable', choice);
    }
  }

  async function readUser(field: string): Promise<string | null> {
    try {
      return await readUserValue(userId, field, true);
    } catch (error) {
      if (error instanceof ToolValueNotFoundError) return null;
      throw error;
    }
  }

  /** The saved key of the agent. Its secret fields are what results are checked for. */
  async function readAgent(
    slot: string,
    isSensitive: (field: string) => boolean,
  ): Promise<AgentSecretValues> {
    const agentId = agent?.id;
    const values = agentId ? await read('agent', () => readAgentSecret({ agentId, slot })) : null;
    if (values == null) throw new AgentCredentialError('key_needed', 'agent');
    const secrets = Object.entries(values).flatMap(([field, value]) =>
      isSensitive(field) ? [value] : [],
    );
    redactors.set(slot, createRedactor(secrets));
    return values;
  }

  async function values(
    toolName: string,
    authFields: string[],
  ): Promise<AgentSecretValues | undefined> {
    const slot = getCredentialSlot(toolName);
    const choice = chosen(toolName);
    if (choice == null || authFields.length === 0) return undefined;
    requireAllowed(choice);
    if (choice === 'agent') {
      const saved = await readAgent(slot, isSecretField);
      const own = authFields.map((authField) => {
        const field = getOwnField(authField);
        return [field, saved[field]] as const;
      });
      /** The tool would read the deployment's value for one that is missing. */
      if (own.some(([, value]) => !value)) throw new AgentCredentialError('key_needed', choice);
      return Object.fromEntries(own);
    }
    const own = await Promise.all(
      authFields.map(async (authField) => {
        for (const field of getPersonalFields(authField)) {
          const value = await read(choice, () => readUser(field));
          if (value) return [field, value] as const;
        }
        throw new AgentCredentialError('key_needed', choice);
      }),
    );
    return Object.fromEntries(own);
  }

  async function webSearch(settings: TCustomConfig['webSearch']): Promise<WebSearchAuthResult> {
    const choice = chosen(Tools.web_search);
    if (choice == null) throw new Error('This agent has no choice for web search');
    requireAllowed(choice);
    let owner: WebSearchOwner;
    if (choice === 'agent') {
      const plain = new Set(
        getOwnWebSearchFields(settings, env).flatMap((field) =>
          field.sensitive ? [] : [field.name],
        ),
      );
      owner = {
        kind: choice,
        values: await readAgent(Tools.web_search, (field) => !plain.has(field)),
      };
    } else {
      owner = { kind: choice, read: readUser };
    }
    const result = await loadOwnWebSearchAuth({ owner, userId, config: settings, env });
    if (result.authenticated) return result;
    const isUnreadable = result.gaps.some(({ reason }) => reason === 'unavailable');
    throw new AgentCredentialError(isUnreadable ? 'key_unreadable' : 'key_needed', choice);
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
    has: (toolName) => chosen(toolName) != null,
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
        if (chosen(name) != null) {
          Object.assign(factories, { [name]: guardFactory(name, factories[name]) });
        }
      }
      return factories;
    },
  };
}
