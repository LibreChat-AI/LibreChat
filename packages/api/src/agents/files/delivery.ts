import {
  mergeFileConfig,
  getEndpointFileConfig,
  resolveUseResponsesApi,
  getCustomEndpointProvider,
  isSpeechProviderConfigured,
  resolveTurnLLMDeliveryPath,
  hasInferredLLMDeliveryPath,
} from 'librechat-data-provider';
import type {
  TurnDeliveryRouting,
  TurnDeliveryFile,
  TurnFileConsumers,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import { collectModelBoundHistoricalFileIdState } from '~/middleware/modelBoundContent';
import { registerRuntimeDeliveryRouting } from '~/protection/metadata';

/** The app config a turn's attachment routing reads. */
export type TurnDeliveryConfig = Pick<AppConfig, 'fileConfig' | 'speech' | 'endpoints'>;

/** The fields of an agent that route its attachments. */
export interface TurnDeliveryAgent {
  provider: string;
  /** The endpoint name initialization records before it swaps `provider` for the backing
   *  client; an agent loaded without one is routed by its provider. */
  endpoint?: string | null;
  /** The Responses API setting the turn runs on, once initialization has decided it. */
  model_parameters?: { useResponsesApi?: boolean } | null;
}

/**
 * Settles how the agent running a turn receives its attachments.
 *
 * Read once, after initialization has resolved the backing provider and the Responses API
 * decision: the file policy is the one configured under the endpoint's own name, the media
 * dialect is the one its config declares rather than the client family it runs as, and the
 * Responses setting is the one the model call uses. Every reader of a turn route consumes the
 * returned value, so delivery, steering and child run-file encoding cannot answer differently.
 */
export function resolveTurnDeliveryRouting({
  agent,
  config,
}: {
  agent: TurnDeliveryAgent;
  config?: TurnDeliveryConfig;
}): TurnDeliveryRouting {
  const endpoint = agent.endpoint ?? agent.provider;
  const fileConfig = mergeFileConfig(config?.fileConfig);
  return registerRuntimeDeliveryRouting({
    fileConfig,
    endpointConfig: getEndpointFileConfig({ fileConfig, endpoint }),
    endpoint,
    endpointProvider: getCustomEndpointProvider(config?.endpoints?.custom, endpoint),
    useResponsesApi: resolveUseResponsesApi(agent.model_parameters?.useResponsesApi),
    sttConfigured: isSpeechProviderConfigured(config?.speech?.stt),
  });
}

/** Routing is frozen once registered, so a settled attachment budget yields a new registered route. */
export function withOverBudgetFileIds(
  routing: TurnDeliveryRouting,
  overBudgetFileIds: ReadonlySet<string>,
): TurnDeliveryRouting {
  return registerRuntimeDeliveryRouting({ ...routing, overBudgetFileIds });
}

/** What a turn without Run Code reads in place of a spreadsheet stored for Run Code alone. */
export const getDeferredTextNote = (filename?: string | null): string =>
  `The spreadsheet "${filename ?? 'attachment'}" was stored for Run Code and its contents were not extracted as text. It can only be read with Run Code (code execution). If Run Code is not available in this chat, tell the user to enable it and send the message again.`;

/** One attachment as this turn delivers it, without mutating the stored record. A record whose
 *  text was deferred at upload (`textDerivation: 'deferred'`) carries the note when sent as text. */
export function resolveTurnAttachment<
  T extends TurnDeliveryFile & { filename?: string | null; bytes?: number },
>(file: T, routing: TurnDeliveryRouting | undefined, consumers: TurnFileConsumers | undefined): T {
  if (routing == null || !hasInferredLLMDeliveryPath(file)) {
    return file;
  }
  const llmDeliveryPath = resolveTurnLLMDeliveryPath(routing, file, consumers);
  /* An endpoint whose route for the type is 'none' with no file tool still delivers nothing,
   * like any unreadable type today. */
  if (llmDeliveryPath === 'text' && !file.text && file.metadata?.textDerivation === 'deferred') {
    const text = getDeferredTextNote(file.filename);
    /* bytes = the note, so per-file and aggregate size limits price what is actually sent. */
    return { ...file, llmDeliveryPath, text, bytes: Buffer.byteLength(text) };
  }
  if (llmDeliveryPath == null || llmDeliveryPath === file.llmDeliveryPath) {
    return file;
  }
  return { ...file, llmDeliveryPath };
}

/** Materialize the exact turn route before admission without mutating stored records. */
export function applyTurnDelivery<
  T extends TurnDeliveryFile & { filename?: string | null; bytes?: number },
>(
  files: T[],
  { routing, consumers }: { routing?: TurnDeliveryRouting; consumers?: TurnFileConsumers },
): T[] {
  if (routing == null) {
    return files;
  }
  let changed = false;
  const result = files.map((file) => {
    const next = resolveTurnAttachment(file, routing, consumers);
    changed ||= next !== file;
    return next;
  });
  return changed ? result : files;
}

/**
 * Checkpoints replay already encoded content; current tools and policy cannot remove it.
 * A referenced inferred tool file carrying extracted text may have been delivered as fallback.
 * Charge that text conservatively even if fallback was since disabled. Explicit destinations
 * and records predating routing keep their existing accounting; no stored record is changed.
 */
export function applyCheckpointDelivery<T extends TurnDeliveryFile>(files: T[]): T[] {
  return files.map((file) =>
    hasInferredLLMDeliveryPath(file) && file.llmDeliveryPath === 'none' && file.text
      ? { ...file, llmDeliveryPath: 'text' }
      : file,
  );
}

/**
 * A primary agent's tool route cannot decide whether a handoff receives text. Keep
 * owner-hydrated candidates until each receiver resolves them, then add only text absent
 * from the shared prompt to its scoped context. The existing scoped-context pipeline owns
 * endpoint filtering, aggregate admission, inspection and extraction for these copies.
 *
 * A file the conversation leaves out is no candidate, whoever would receive it. It has to be
 * said here: left out of the replay, it is no longer among the shared prompt files, which is
 * the only other thing that keeps a file from being offered to a receiver as text.
 */
export function resolveScopedTurnAttachments<
  T extends TurnDeliveryFile & { file_id: string } & { filename?: string | null; bytes?: number },
>({
  agents,
  sharedConversationAgentIds,
  resendFiles,
  messages,
  historicalFiles,
  requestAttachments,
  sharedRunAttachmentIds,
  attachmentsByAgentId,
  excluded,
}: {
  agents: readonly {
    agentId: string;
    agent: {
      deliveryRouting?: TurnDeliveryRouting;
      fileConsumers?: TurnFileConsumers;
    };
  }[];
  /** Only the primary/handoff graph shares root conversation files. */
  sharedConversationAgentIds: readonly string[];
  resendFiles?: boolean;
  messages: Parameters<typeof collectModelBoundHistoricalFileIdState>[0];
  historicalFiles?: ReadonlyMap<string, T>;
  requestAttachments: readonly T[];
  sharedRunAttachmentIds: ReadonlySet<string>;
  attachmentsByAgentId?: Map<string, T[]> | Record<string, T[]>;
  /** Files the conversation leaves out of later turns. */
  excluded?: readonly string[] | null;
}): Map<string, T[]> {
  const leftOut = new Set(excluded ?? []);
  const withheld = (fileId: string): boolean =>
    sharedRunAttachmentIds.has(fileId) || leftOut.has(fileId);
  const candidates = new Map<string, T>();
  for (const fileId of collectModelBoundHistoricalFileIdState(resendFiles === false ? [] : messages)
    .fileIds) {
    const file = historicalFiles?.get(fileId);
    if (file && !withheld(fileId)) candidates.set(fileId, file);
  }
  for (const file of requestAttachments) {
    if (!withheld(file.file_id)) candidates.set(file.file_id, file);
  }
  const sharedAgents = new Set(sharedConversationAgentIds);
  const result = new Map<string, T[]>();
  for (const { agentId, agent } of agents) {
    const scoped =
      attachmentsByAgentId instanceof Map
        ? (attachmentsByAgentId.get(agentId) ?? [])
        : (attachmentsByAgentId?.[agentId] ?? []);
    const files = new Map(scoped.map((file) => [file.file_id, file]));
    for (const [fileId, file] of sharedAgents.has(agentId) ? candidates : []) {
      if (files.has(fileId)) continue;
      const resolved = resolveTurnAttachment(file, agent.deliveryRouting, agent.fileConsumers);
      if (resolved.llmDeliveryPath === 'text' && resolved.text) files.set(fileId, resolved);
    }
    result.set(agentId, [...files.values()]);
  }
  return result;
}
