import { logger } from '@librechat/data-schemas';
import { isEphemeralAgentId, stripAgentIdSuffix } from 'librechat-data-provider';
import {
  areCommandSecrets,
  sealCommandSecrets,
  COMMAND_SECRETS_MAX_COUNT,
} from '@librechat/code/secrets';
import type { CommandSecretsRequest } from '@librechat/code/secrets';
import type { AllMethods, AppConfig } from '@librechat/data-schemas';
import type { CodeEnvironmentConfig, CodeExecutionContext } from '~/agents/execution';
import type { CommandSecretName, SealAnswer, SealQuestion } from './types';
import type { WorkerStatusReader } from '~/code/capabilities';
import { decryptCredential } from '~/crypto/credentials';
import { getRunSecrets } from '~/agents/host/context';
import { getSafeErrorMetadata } from '~/utils/errors';
import { allowsSecrets } from './refusal';
import { takeFitting } from './size';

/** By when a command has to have started. It covers the longest wait for a busy computer. */
const SEAL_LIFETIME_MS = 60 * 60 * 1000;

type SecretMethods = Pick<AllMethods, 'listAgentSecrets' | 'findCodingSecrets'>;

/** Whose computer a command runs on, which decides whose values it may use. */
function getComputerOwner(environment: CodeEnvironmentConfig): 'operator' | 'person' | 'other' {
  if (environment.principalType === 'user') return 'person';
  const isOperators =
    environment.owner === 'deployment' || environment.principalType === 'deployment';
  return isOperators ? 'operator' : 'other';
}

/** The names that commands of this agent find, for the description of its tool. */
export async function listCommandSecrets(
  db: Pick<SecretMethods, 'listAgentSecrets'>,
  agentId: string,
): Promise<CommandSecretName[]> {
  const rows = await db.listAgentSecrets([agentId]);
  return rows.flatMap(({ name, hosts, uses }) => (uses.coding ? [{ name, hosts }] : []));
}

/**
 * Seals what one command of this person may use. On the operator's computers these are the values
 * of the agent. On a person's own computer it is what they saved for the agent themselves: as an
 * editor, or as a value of their own. The worker's key is read here and never taken from the
 * question, because whoever holds it can open the values.
 */
export async function sealAgentSecrets(
  { db, readWorker }: { db: SecretMethods; readWorker: WorkerStatusReader },
  { userId, config }: { userId: string; config?: Pick<AppConfig, 'endpoints'> },
  { agentId, worker, request, requestId }: SealQuestion,
): Promise<SealAnswer> {
  const answer: SealAnswer = { sealed: null, own: [], unavailable: [] };
  const environments = config?.endpoints?.agents?.statefulCodeSessions?.environments;
  const environment = environments?.find(({ id }) => id === worker.environmentId);
  if (!environment || !allowsSecrets(config)) return answer;
  const [{ secrets, own }, status] = await Promise.all([
    db.findCodingSecrets({ agentId, userId }),
    readWorker(worker, environments),
  ]);
  const key = status?.commandSecrets?.publicKey;
  if (secrets.length === 0 || key == null) return answer;

  const owner = getComputerOwner(environment);
  const ownValues = new Map(own.map((row) => [row.name, row]));
  const opened = await Promise.all(
    secrets.slice(0, COMMAND_SECRETS_MAX_COUNT).map(async (secret) => {
      const { name, hosts, setBy, value } = secret;
      const mine = owner === 'person' ? ownValues.get(name) : undefined;
      const allowed = mine ? hosts.filter((host) => mine.hosts.includes(host)) : hosts;
      const isAgents = owner === 'operator' || (owner === 'person' && setBy === userId);
      const stored = mine?.value ?? (isAgents ? value : undefined);
      if (stored == null || allowed.length === 0) {
        (owner === 'person' ? answer.own : answer.unavailable).push(name);
        return [];
      }
      return [{ name, hosts: allowed, value: await decryptCredential(stored) }];
    }),
  );
  const { fit: values, left } = takeFitting(opened.flat());
  (owner === 'person' ? answer.own : answer.unavailable).push(...left);
  if (values.length === 0) return answer;
  if (!areCommandSecrets(values)) throw new Error('A saved secret cannot be used by a command');
  const expiresAt = Date.now() + SEAL_LIFETIME_MS;
  const options = { publicKey: key, workerId: worker.workerId, requestId, expiresAt };
  return { ...answer, sealed: sealCommandSecrets(request, { ...options, secrets: values }) };
}

/** Gives a copy of an agent its secrets without the values, which the copy's editors add again. */
export async function copySecretsToAgent(
  db: Pick<AllMethods, 'copyAgentSecrets'>,
  fromAgentId: string,
  toAgentId: string,
): Promise<void> {
  try {
    await db.copyAgentSecrets(fromAgentId, toAgentId);
  } catch (error) {
    /** The copy is complete without them, and they can be added by hand. */
    logger.error('[agentSecrets] The secrets were not copied', getSafeErrorMetadata(error));
  }
}

interface CommandSecretsParams {
  agent?: { id?: string | null } | null;
  config?: Pick<AppConfig, 'endpoints'>;
}

function getSavedAgentId({ agent, config }: CommandSecretsParams): string | undefined {
  const id = agent?.id && stripAgentIdSuffix(agent.id);
  return id && !isEphemeralAgentId(id) && allowsSecrets(config) ? id : undefined;
}

export interface CommandSecretsDeps {
  db: SecretMethods;
  readWorker: WorkerStatusReader;
}

export interface CommandSecrets {
  /**
   * Resolves the code environment of an agent together with the names of its secrets. Both are read
   * at the same time.
   */
  describe: (
    params: CommandSecretsParams & {
      enabled: boolean;
      base: CodeExecutionContext;
      resolved: Promise<CodeExecutionContext>;
    },
  ) => Promise<CodeExecutionContext>;
  /** Seals the secrets for one command, or nothing where the agent has none. */
  sealer: (
    params: CommandSecretsParams & {
      userId: string;
      context: CodeExecutionContext;
      /** What `describe` found when the agent was prepared. */
      known?: CommandSecretName[];
    },
  ) => CommandSealer | undefined;
}

export type CommandSealer = (
  request: CommandSecretsRequest,
  options: { requestId: string; bypassCache?: boolean },
) => Promise<SealAnswer>;

/** For the tools of a run. In a run process, the web process reads and seals. */
export function createCommandSecrets(deps: CommandSecretsDeps): CommandSecrets {
  return {
    describe: async ({ enabled, base, resolved, ...params }) => {
      const agentId = getSavedAgentId(params);
      if (!enabled || !agentId || base.environmentType !== 'attached') return resolved;
      const ask = getRunSecrets()?.commands;
      const names = (ask ? ask.list(agentId) : listCommandSecrets(deps.db, agentId)).catch(
        (error: unknown) => {
          /** The turn goes on, and its commands run without them. */
          logger.warn('[agentSecrets] No names were read', getSafeErrorMetadata(error));
          return [];
        },
      );
      const [context, commandSecrets] = await Promise.all([resolved, names]);
      return { ...context, commandSecrets };
    },
    sealer: ({ userId, context, known, ...params }) => {
      const agentId = getSavedAgentId(params);
      const { environmentId, bridgeWorkerId: workerId, baseUrl, codeWorkspace } = context;
      if (!agentId || !workerId || known?.length === 0) return undefined;
      if (codeWorkspace?.commandSecrets !== true) return undefined;
      return (request, { requestId, bypassCache }) => {
        const { workspaceId, worktree, cwd, detached, command, environmentAction } = request;
        const question: SealQuestion = {
          agentId,
          requestId,
          worker: { environmentId, workerId, baseUrl, bypassCache },
          /** Only what the sealed form is bound to. */
          request: { workspaceId, worktree, cwd, detached, command, environmentAction },
        };
        const ask = getRunSecrets()?.commands;
        return ask
          ? ask.seal(question)
          : sealAgentSecrets(deps, { userId, config: params.config }, question);
      };
    },
  };
}
