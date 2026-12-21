import { createHash } from 'node:crypto';
import { EModelEndpoint } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { ConversationRecord } from './formats';
import type { AssetStorage } from './assets';
import type { Archive } from './archive';
import { createAssets, collectAssets } from './assets';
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
  processConversation(data: object, batch: Batch, user: string, model: string): Map<string, string>;
  getImporter(
    data: object,
  ): (data: object, user: string, builder: () => Batch, role?: string) => Promise<void>;
}

/** One owner and config snapshot per run. Resolve deployment-specific models once per endpoint. */
export function createWriter(
  deps: ImportWriter,
  config: AppConfig,
  user: string,
  mimeTypes: string[],
  role?: string,
  tenantId?: string,
): (row: ConversationRecord, archive: Archive) => Promise<boolean> {
  const defaults = new Map<string, string>();
  const assets = createAssets(deps, config, user, mimeTypes, tenantId);
  return async (row, archive) => {
    const { data, format } = row;
    const digest = createHash('sha256').update(format).update(JSON.stringify(data)).digest('hex');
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
    const endpoint = format === 'Claude' ? EModelEndpoint.anthropic : EModelEndpoint.openAI;
    const model =
      defaults.get(endpoint) ??
      (await deps.resolveImportDefaultModel({
        endpoint,
        requestUserId: user,
        userRole: role,
      }));
    defaults.set(endpoint, model);
    if (format === 'ChatGPT') {
      const refs = collectAssets(data);
      const ids = deps.processConversation(data, batch, user, model);
      if (!batch.messages.length) {
        return false;
      }
      try {
        await assets.attach(archive, refs, ids, batch.messages);
        await batch.saveBatch();
        assets.commit();
        return true;
      } catch (error) {
        await assets.rollback();
        throw error;
      }
    } else {
      const thread = convertThread(row);
      batch.startConversation(thread.endpoint);
      for (const message of thread.messages) {
        batch.saveMessage({ ...message, model });
      }
      batch.finishConversation(thread.title, thread.createdAt, {}, model, thread.updatedAt);
    }
    if (!batch.messages.length) {
      return false;
    }
    await batch.saveBatch();
    return true;
  }
}
