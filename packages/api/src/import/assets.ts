import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { createFallbackRetentionDate } from '@librechat/data-schemas';
import {
  EModelEndpoint,
  FileContext,
  fileConfig,
  mergeFileConfig,
  getEndpointFileConfig,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Archive } from './archive';
import { record } from './archive';

interface Asset {
  file_id: string;
  filename: string;
  filepath: string;
  bytes: number;
  type: string;
  source: string;
  user: string;
  tenantId?: string;
  expiredAt?: Date;
}

export interface AssetStorage {
  determineFileType(
    buffer: Buffer,
    metadata: true,
  ): Promise<{ mime: string; ext: string } | undefined>;
  getFileStrategy(config: AppConfig, options: { isImage: boolean }): string;
  getStrategyFunctions(source: string): {
    saveBuffer?: (options: {
      userId: string;
      tenantId?: string;
      fileName: string;
      buffer: Buffer;
      basePath: string;
    }) => Promise<string>;
    deleteFile(
      req: { config: AppConfig; user: { id: string; tenantId?: string } },
      file: Asset,
    ): Promise<unknown>;
  };
  findImportAttachment(
    user: string,
    digest: string,
  ): Promise<Omit<Asset, 'user' | 'tenantId' | 'expiredAt'> | null>;
  createFile(
    file: Asset & { context: FileContext; importDigest: string },
    disableTTL: boolean,
  ): Promise<object | null>;
  claimImportRollback(user: string, fileId: string): Promise<boolean>;
  deleteFileByFilter(filter: {
    file_id: string;
    user: string;
    tenantId?: string;
  }): Promise<unknown>;
  logger: { error(message: string): void };
}

/** A referenced .dat member is the only source of bytes. Never resolve a supplied URL or file ID. */
export function collectAssets(data: Record<string, unknown>): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  if (!record(data.mapping)) {
    return found;
  }
  for (const [id, node] of Object.entries(data.mapping)) {
    if (!record(node) || !record(node.message) || !record(node.message.content)) {
      continue;
    }
    const { content, metadata } = node.message;
    const ids = new Set<string>();
    function add(pointer: unknown) {
      if (typeof pointer === 'string') {
        const name = pointer.replace(/^(file-service|sediment):\/\//, '');
        if (/^[a-zA-Z0-9_-]{1,200}$/.test(name)) {
          ids.add(name);
        }
      }
    }
    if (record(metadata) && Array.isArray(metadata.attachments)) {
      for (const attachment of metadata.attachments) {
        if (record(attachment)) {
          add(attachment.id);
        }
      }
    }
    if (record(content) && Array.isArray(content.parts)) {
      content.parts = content.parts.flatMap((part: unknown) => {
        if (!record(part)) {
          return typeof part === 'string' ? [part] : [];
        }
        add(part.asset_pointer);
        if (record(part.audio_asset_pointer)) {
          add(part.audio_asset_pointer.asset_pointer);
        }
        return typeof part.text === 'string' ? [part.text] : [];
      });
    }
    if (ids.size) {
      found.set(id, ids);
    }
  }
  return found;
}

export function createAssets(
  deps: AssetStorage,
  config: AppConfig,
  user: string,
  mimeTypes: string[],
  tenantId?: string,
): {
  attach(
    archive: Archive,
    refs: Map<string, Set<string>>,
    ids: Map<string, string>,
    messages: Record<string, unknown>[],
    endpoint?: string,
  ): Promise<void>;
  commit(): void;
  rollback(): Promise<void>;
} {
  // The writer is scoped to one owner and archive. Retain metadata only, and never
  // roll back a file that a previously committed conversation already references.
  const committed = new Map<string, Asset | null>();
  const stored = new Map<string, Asset>();
  async function attach(
    archive: Archive,
    refs: Map<string, Set<string>>,
    ids: Map<string, string>,
    messages: Record<string, unknown>[],
    endpoint: string = EModelEndpoint.openAI,
  ) {
    if (!refs.size) {
      return;
    }
    const policy = getEndpointFileConfig({
      fileConfig: mergeFileConfig(config.fileConfig),
      endpoint,
    });
    if (policy.disabled) {
      return;
    }
    const byId = new Map(messages.map((message) => [message.messageId, message]));
    for (const [id, pointers] of refs) {
      const message = byId.get(ids.get(id));
      if (!message) {
        continue;
      }
      const files: Asset[] = [];
      let total = 0;
      for (const pointer of pointers) {
        if (policy.fileLimit != null && files.length >= policy.fileLimit) {
          break;
        }
        const entry = archive.asset(pointer);
        if (!entry || committed.get(entry.name) === null) {
          continue;
        }
        let file = stored.get(entry.name) ?? committed.get(entry.name);
        if (!file) {
          if (
            policy.fileSizeLimit != null &&
            policy.fileSizeLimit > 0 &&
            entry.size > policy.fileSizeLimit
          ) {
            committed.set(entry.name, null);
            continue;
          }
          if (policy.totalSizeLimit != null && total + entry.size > policy.totalSizeLimit) {
            continue;
          }
          const buffer = await entry.read();
          const type =
            (await deps.determineFileType(buffer, true)) ??
            (isUtf8(buffer) && !buffer.includes(0)
              ? { mime: 'text/plain', ext: 'txt' }
              : undefined);
          if (
            !type ||
            !mimeTypes.includes(type.mime) ||
            !fileConfig.checkType(type.mime, policy.supportedMimeTypes)
          ) {
            committed.set(entry.name, null);
            continue;
          }
          const isImage = type.mime.startsWith('image/');
          const source = deps.getFileStrategy(config, { isImage });
          const { saveBuffer } = deps.getStrategyFunctions(source);
          if (!saveBuffer) {
            committed.set(entry.name, null);
            continue;
          }
          // Reuse only a server-registered attachment for this owner and these exact bytes.
          const importDigest = createHash('sha256')
            .update(JSON.stringify([entry.name, source, type.mime]))
            .update(buffer)
            .digest('hex');
          const previous = await deps.findImportAttachment(user, importDigest);
          if (previous) {
            file = { ...previous, user, tenantId };
            committed.set(entry.name, file);
          } else {
            const file_id = randomUUID();
            const filename = file_id + '.' + type.ext;
            const filepath = await saveBuffer({
              userId: user,
              tenantId,
              buffer,
              fileName: filename,
              basePath: isImage ? 'images' : 'uploads',
            });
            file = {
              user,
              tenantId,
              file_id,
              filename,
              filepath,
              source,
              type: type.mime,
              bytes: buffer.length,
              ...(message.expiredAt instanceof Date && { expiredAt: message.expiredAt }),
            };
            stored.set(entry.name, file);
            if (
              !(await deps.createFile(
                {
                  ...file,
                  importDigest,
                  // The message write places a hold on permanent files. If the process
                  // stops before then, the file sweep removes storage and metadata.
                  expiredAt: file.expiredAt ?? createFallbackRetentionDate(),
                  context: FileContext.message_attachment,
                },
                true,
              ))
            ) {
              throw new Error('Unable to register import attachment');
            }
          }
        }
        if (policy.totalSizeLimit == null || total + file.bytes <= policy.totalSizeLimit) {
          files.push(file);
          total += file.bytes;
        }
      }
      if (files.length) {
        message.files = files;
      }
    }
  }
  function commit() {
    for (const [name, file] of stored) {
      committed.set(name, file);
    }
    stored.clear();
  }
  async function rollback() {
    for (const file of stored.values()) {
      try {
        if (!(await deps.claimImportRollback(user, file.file_id))) {
          continue;
        }
        await deps
          .getStrategyFunctions(file.source)
          .deleteFile({ config, user: { id: user, tenantId } }, file);
        await deps.deleteFileByFilter({ file_id: file.file_id, user, tenantId });
      } catch {
        deps.logger.error('[imports] Failed to roll back an attachment');
      }
    }
    stored.clear();
  }
  return { attach, commit, rollback };
}
