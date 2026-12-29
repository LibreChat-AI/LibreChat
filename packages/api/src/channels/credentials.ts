import { z } from 'zod';
import { Constants } from 'librechat-data-provider';
import {
  channelKeyKind,
  isChannelKeyKind,
  buildChannelResponseInput,
  channelResponseInputsEqual,
} from '@librechat/data-schemas';
import type {
  AgentApiKeyBinding,
  AgentApiKeyListItem,
  AgentChannelRecord,
  ChannelRunRecord,
  ChannelRunStorage,
  ResponseOwner,
  ResponseStorage,
  IUser,
} from '@librechat/data-schemas';
import type { Request } from 'express';
import type { ChannelRunDependencies } from './runs';
import { channelMemory, hasChannelRunAuthority } from './runs';

export interface ChannelResponseCredentialDependencies {
  encrypt: (value: string) => Promise<string>;
  decrypt: (value: string) => Promise<string>;
  storage: Pick<ChannelRunStorage, 'read' | 'attachResponseCredential'>;
  responses: Pick<ResponseStorage, 'read'>;
  getChannel: (id: string) => Promise<AgentChannelRecord | null>;
  resolvePrincipal: ChannelRunDependencies['resolvePrincipal'];
  createKey: (input: {
    userId: string;
    name: string;
    expiresAt: Date;
    binding: AgentApiKeyBinding;
  }) => Promise<{ id: string; key: string }>;
  getKey: (keyId: string, userId: string) => Promise<AgentApiKeyListItem | null>;
  deleteKey: (keyId: string, userId: string) => Promise<boolean>;
  lifetimeMs: () => Promise<number>;
  now?: () => number;
}

const inputPartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('input_text'), text: z.string() }).strict(),
  z
    .object({
      type: z.literal('input_image'),
      file_id: z.string().min(1),
      detail: z.enum(['auto', 'low', 'high']).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('input_file'),
      file_id: z.string().min(1),
      filename: z.string().optional(),
    })
    .strict(),
]);
const inputItemSchema = z
  .object({
    type: z.literal('message'),
    role: z.literal('user'),
    content: z.array(inputPartSchema).min(1),
  })
  .strict();
const requestSchema = z
  .object({
    model: z.string(),
    input: z.union([z.string(), z.array(inputItemSchema).min(1)]),
    background: z.literal(true),
    store: z.literal(true),
    stream: z.literal(false).optional(),
    previous_response_id: z.string().optional(),
    timezone: z.string().optional(),
    memory: z.literal('none').optional(),
  })
  .strict();
const bindingFor = (run: ChannelRunRecord): AgentApiKeyBinding => ({
  kind: channelKeyKind(run),
  id: `${run.channelId}/${run.runId}`,
});
const previousResponse = (run: ChannelRunRecord) =>
  run.execution?.parentMessageId === Constants.NO_PARENT
    ? undefined
    : run.execution?.parentMessageId;

/** Raw keys cross only the guarded gateway boundary; durable state retains encrypted keys and immutable grant references. */
export function createChannelResponseCredentials(deps: ChannelResponseCredentialDependencies) {
  const now = deps.now ?? Date.now;
  async function current(
    binding: AgentApiKeyBinding,
    keyId: string,
    owner: ResponseOwner,
    agentId?: string,
  ) {
    if (!isChannelKeyKind(binding.kind) || !keyId) return null;
    const [channelId, runId, extra] = binding.id.split('/');
    if (!channelId || !runId || extra != null) return null;
    const run = await deps.storage.read(owner.tenantId || '_', channelId, runId);
    if (
      !run ||
      run.principal.userId !== owner.userId ||
      run.execution?.apiKeyId !== keyId ||
      run.execution.protocol !== 'responses' ||
      (agentId != null && run.agentId !== agentId)
    )
      return null;
    const [authorized, key] = await Promise.all([
      deps
        .getChannel(channelId)
        .then((channel) =>
          channel ? hasChannelRunAuthority(channel, run, deps.resolvePrincipal) : false,
        ),
      deps.getKey(keyId, run.principal.userId),
    ]);
    // A key read early must still be unexpired after the independent policy lookup finishes.
    return authorized && eligibleKey(run, key) ? run : null;
  }
  /** Either channel kind will do: a run keeps the key it began with when it is classed or turns
   *  private later, since the kind only tells an older server which runs to leave alone. */
  function validKeyRecord(run: ChannelRunRecord, key: AgentApiKeyListItem | null): boolean {
    const execution = run.execution;
    if (!execution?.apiKeyId || execution.protocol !== 'responses') return false;
    return Boolean(
      key &&
        key.id === execution.apiKeyId &&
        isChannelKeyKind(key.binding?.kind) &&
        key.binding?.id === bindingFor(run).id &&
        (key.expiresAt == null ||
          (Number.isFinite(new Date(key.expiresAt).getTime()) &&
            new Date(key.expiresAt).getTime() > now())),
    );
  }
  function eligibleKey(run: ChannelRunRecord, key: AgentApiKeyListItem | null): boolean {
    return Boolean(run.execution?.encryptedApiKey && validKeyRecord(run, key));
  }
  async function isCurrent(run: ChannelRunRecord): Promise<boolean> {
    const execution = run.execution;
    if (!execution?.apiKeyId) return true;
    if (execution.protocol !== 'responses' || !execution.encryptedApiKey) return false;
    return eligibleKey(run, await deps.getKey(execution.apiKeyId, run.principal.userId));
  }
  /** Whether an ended run's key record still exists, belongs to this run, and has not expired. */
  async function hasCurrentKey(run: ChannelRunRecord): Promise<boolean> {
    const execution = run.execution;
    if (!execution?.apiKeyId || execution.protocol !== 'responses') return false;
    return validKeyRecord(run, await deps.getKey(execution.apiKeyId, run.principal.userId));
  }
  async function reveal(run: ChannelRunRecord): Promise<string> {
    const execution = run.execution;
    if (!execution?.apiKeyId || !execution.encryptedApiKey)
      throw new Error('Response credential unavailable');
    if (!(await isCurrent(run))) throw new Error('Response credential authority changed');
    return deps.decrypt(execution.encryptedApiKey);
  }
  return {
    isCurrent: (run: ChannelRunRecord): Promise<boolean> => isCurrent(run),
    hasCurrentKey: (run: ChannelRunRecord): Promise<boolean> => hasCurrentKey(run),
    /** Deletes the run's key, so that no Response can be created or executed with it anymore. */
    async retire(run: ChannelRunRecord): Promise<void> {
      if (run.execution?.apiKeyId)
        await deps.deleteKey(run.execution.apiKeyId, run.principal.userId);
    },
    async provision(run: ChannelRunRecord): Promise<string> {
      if (run.execution?.apiKeyId) return reveal(run);
      if (
        !run.execution ||
        run.execution.deliveryKey ||
        run.execution.enqueueAttemptedAt ||
        run.cancellationRequested ||
        !run.leaseOwner
      )
        throw new Error('Response credential admission changed');
      const lifetimeMs = await deps.lifetimeMs();
      if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs <= 0)
        throw new Error('Invalid response credential policy');
      const key = await deps.createKey({
        userId: run.principal.userId,
        name: 'Channel response run',
        expiresAt: new Date(now() + lifetimeMs),
        binding: bindingFor(run),
      });
      let saved: ChannelRunRecord;
      try {
        saved = await deps.storage.attachResponseCredential(
          run.tenantId,
          { runId: run.runId, owner: run.leaseOwner, epoch: run.leaseEpoch },
          { apiKeyId: key.id, encryptedApiKey: await deps.encrypt(key.key) },
          now(),
        );
      } catch (error) {
        const currentRun = await deps.storage.read(run.tenantId, run.channelId, run.runId);
        const winner = currentRun?.execution;
        const sameAdmission =
          currentRun &&
          winner?.apiKeyId &&
          winner.encryptedApiKey &&
          winner.protocol === 'responses' &&
          currentRun.principal.userId === run.principal.userId &&
          currentRun.agentId === run.agentId &&
          winner.requestId === run.execution.requestId &&
          currentRun.leaseOwner === run.leaseOwner &&
          currentRun.leaseEpoch === run.leaseEpoch;
        if (!sameAdmission) {
          if (winner?.apiKeyId !== key.id) await deps.deleteKey(key.id, run.principal.userId);
          throw error;
        }
        saved = currentRun;
      }
      if (saved.execution?.apiKeyId !== key.id) await deps.deleteKey(key.id, run.principal.userId);
      return reveal(saved);
    },
    async authorizeSource(
      binding: AgentApiKeyBinding,
      keyId: string,
      owner: ResponseOwner,
      agentId: string,
    ): Promise<boolean> {
      return Boolean(await current(binding, keyId, owner, agentId));
    },
    async authorizeRequest(input: {
      keyId: string;
      binding: AgentApiKeyBinding;
      user: IUser;
      request: Request;
    }): Promise<boolean> {
      const owner = { userId: String(input.user._id), tenantId: input.user.tenantId };
      const run = await current(input.binding, input.keyId, owner);
      if (!run) return false;
      const pathname = input.request.originalUrl.split('?')[0];
      if (input.request.method === 'POST' && pathname === '/api/agents/v1/responses') {
        if (run.cancellationRequested) return false;
        const parsed = requestSchema.safeParse(input.request.body);
        return (
          parsed.success &&
          parsed.data.model === run.agentId &&
          channelResponseInputsEqual(parsed.data.input, buildChannelResponseInput(run)) &&
          parsed.data.previous_response_id === previousResponse(run) &&
          parsed.data.timezone === run.execution?.timezone &&
          parsed.data.memory === channelMemory(run) &&
          input.request.headers['idempotency-key'] === `channel:${run.runId}`
        );
      }
      const path = /^\/api\/agents\/v1\/responses\/(resp_[\w-]+)(\/cancel)?$/.exec(pathname);
      if (!path || (path[2] ? input.request.method !== 'POST' : input.request.method !== 'GET'))
        return false;
      if (path[2] && !run.cancellationRequested) return false;
      const response = await deps.responses.read(owner, path[1]);
      return Boolean(
        response &&
          response.agentId === run.agentId &&
          response.requestKey === `channel:${run.runId}` &&
          response.sourceKeyId === input.keyId &&
          (run.execution?.responseId == null || run.execution.responseId === response.responseId),
      );
    },
  };
}
