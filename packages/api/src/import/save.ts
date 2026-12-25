import { createHash } from 'node:crypto';
import { EModelEndpoint } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { ResolvedImportEndpoint } from '~/conversations/defaults';
import type { ConversationRecord } from './formats';
import type { AssetStorage } from './assets';
import type { Archive } from './archive';
import { pruneEmptyMessages } from '~/conversations/chatgpt';
import { createAssets, collectAssets } from './assets';
import { getPrecomputedImportDigest } from './json';
import { convertThread } from './formats';

interface Batch {
  importDigest?: string;
  importFence?: () => Promise<void>;
  messages: Record<string, unknown>[];
  startConversation(endpoint: string): void;
  saveMessage(message: Record<string, unknown>): void;
  finishConversation(
    title: string,
    created: Date,
    options: object,
    model: string,
    updated: Date,
  ): void;
  saveBatch(): Promise<void>;
}

export interface ProcessChatGptOptions {
  endpoint?: string;
  configuredModels?: readonly string[];
  assetNodeIds?: ReadonlySet<string>;
}

export interface ImportWriter extends AssetStorage {
  prepareConversationImport(
    user: string,
    digest: string,
    write: (fence: () => Promise<void>) => Promise<boolean>,
  ): Promise<boolean>;
  createImportBatchBuilder(
    user: string,
    settings: AppConfig['interfaceConfig'],
    filters: AppConfig['filters'],
    pii: unknown,
  ): Batch;
  resolveImportDefaultModel(options: {
    endpoint: string;
    requestUserId: string;
    userRole?: string;
  }): Promise<string>;
  resolveImportEndpoint?(options: {
    preferredEndpoint: string;
    requestUserId: string;
    userRole?: string;
  }): Promise<ResolvedImportEndpoint>;
  processConversation(
    data: object,
    batch: Batch,
    user: string,
    model: string,
    options?: ProcessChatGptOptions,
  ): Map<string, string>;
  getImporter(
    data: object,
  ): (data: object, user: string, builder: () => Batch, role?: string) => Promise<void>;
}

function availableAssetNodeIds(
  archive: Archive,
  refs: Map<string, Set<string>>,
): Set<string> | undefined {
  const available = new Set<string>();
  for (const [nodeId, pointers] of refs) {
    for (const pointer of pointers) {
      if (archive.asset(pointer)) {
        available.add(nodeId);
        break;
      }
    }
  }
  return available.size > 0 ? available : undefined;
}

/** One owner and config snapshot per run. Resolve deployment-specific endpoints and models once. */
export function createWriter(
  deps: ImportWriter,
  config: AppConfig,
  user: string,
  mimeTypes: string[],
  role?: string,
  tenantId?: string,
): (row: ConversationRecord, archive: Archive) => Promise<boolean> {
  const targets = new Map<string, Promise<ResolvedImportEndpoint>>();
  const assets = createAssets(deps, config, user, mimeTypes, tenantId);

  function resolveTarget(preferredEndpoint: string): Promise<ResolvedImportEndpoint> {
    const cached = targets.get(preferredEndpoint);
    if (cached) {
      return cached;
    }
    const pending = (
      deps.resolveImportEndpoint
        ? deps.resolveImportEndpoint({
            preferredEndpoint,
            requestUserId: user,
            userRole: role,
          })
        : deps
            .resolveImportDefaultModel({
              endpoint: preferredEndpoint,
              requestUserId: user,
              userRole: role,
            })
            .then((model) => ({ endpoint: preferredEndpoint, model }))
    ).catch((error) => {
      targets.delete(preferredEndpoint);
      throw error;
    });
    targets.set(preferredEndpoint, pending);
    return pending;
  }

  return async (row, archive) => {
    const { data, format } = row;
    const digest =
      getPrecomputedImportDigest(data) ??
      createHash('sha256').update(format).update(JSON.stringify(data)).digest('hex');
    return deps.prepareConversationImport(user, digest, (fence) =>
      write(row, archive, digest, fence),
    );
  };

  async function write(
    row: ConversationRecord,
    archive: Archive,
    digest: string,
    fence: () => Promise<void>,
  ) {
    const { data, format } = row;
    const batch = deps.createImportBatchBuilder(
      user,
      config.interfaceConfig,
      config.filters,
      config.messageFilter?.pii,
    );
    batch.importDigest = digest;
    batch.importFence = fence;
    if (format === 'LibreChat' || format === 'Chatbot UI') {
      await deps.getImporter(data)(data, user, () => batch, role);
      return true;
    }
    const preferredEndpoint =
      format === 'Claude' ? EModelEndpoint.anthropic : EModelEndpoint.openAI;
    const target = await resolveTarget(preferredEndpoint);
    if (format === 'ChatGPT') {
      const refs = collectAssets(data);
      const ids = deps.processConversation(data, batch, user, target.model, {
        endpoint: target.endpoint,
        configuredModels: target.configuredModels,
        assetNodeIds: availableAssetNodeIds(archive, refs),
      });
      if (!batch.messages.length) {
        return false;
      }
      try {
        await assets.attach(archive, refs, ids, batch.messages, target.endpoint);
        batch.messages = pruneEmptyMessages(batch.messages);
        if (!batch.messages.length) {
          await assets.rollback();
          return false;
        }
        await batch.saveBatch();
        assets.commit();
        return true;
      } catch (error) {
        await assets.rollback();
        throw error;
      }
    } else {
      const thread = convertThread(row);
      batch.startConversation(target.endpoint);
      for (const message of thread.messages) {
        batch.saveMessage({ ...message, endpoint: target.endpoint, model: target.model });
      }
      batch.finishConversation(thread.title, thread.createdAt, {}, target.model, thread.updatedAt);
    }
    if (!batch.messages.length) {
      return false;
    }
    await batch.saveBatch();
    return true;
  }
}
