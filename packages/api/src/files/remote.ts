import { logger } from '@librechat/data-schemas';
import { FileContext } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { ResponderFile, ServeFile } from './serve';
import { isGeneratedFileContext } from './upload/routing';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isActiveExpirationDate } from './retention';
import { getBasePath } from '~/utils/path';

type StoredFile = ResponderFile &
  Pick<TFile, 'context' | 'metadata' | 'expiresAt' | 'expiredAt'> & {
    user?: { toString(): string } | null;
  };

/** A request that passed remote agent authentication and then the shared file access check. */
type AuthorizedRequest = Request & {
  user?: { id?: string };
  fileAccess?: { file: StoredFile };
};

/** Where a remote agent client downloads a generated file with the credential of its run. */
export function getRemoteAgentFileUrl(fileId: string): string {
  return `${getBasePath()}/api/agents/v1/files/${encodeURIComponent(fileId)}/content`;
}

/**
 * Whether an agent produced the file. MCP files are stored as message attachments, like uploads,
 * so only their provenance tells them apart. Output of the retired Assistants API is left out: no
 * agent wrote it.
 */
function isAgentOutput({ context, metadata }: StoredFile): boolean {
  if (metadata?.mcpFileTransfer != null) {
    return true;
  }
  return context !== FileContext.assistants_output && isGeneratedFileContext(context);
}

function isExpired({ expiresAt, expiredAt }: StoredFile): boolean {
  return [expiresAt, expiredAt].some(
    (date) => date != null && !isActiveExpirationDate(new Date(date)),
  );
}

/**
 * Sends a file to a remote agent client. `fileAccess` answers what the user may read in the app;
 * a remote credential reaches less: only what agents generated for that same user. Uploads,
 * knowledge files and files reached through a shared agent stay behind the browser session.
 */
export function createRemoteAgentFileHandler({
  serveFile,
}: {
  serveFile: ServeFile;
}): (req: AuthorizedRequest, res: Response) => Promise<void> {
  return async (req, res) => {
    const file = req.fileAccess?.file;
    if (!file || isExpired(file)) {
      res.status(404).json({ error: 'Not Found', message: 'File not found' });
      return;
    }
    if (!req.user?.id || file.user?.toString() !== req.user.id || !isAgentOutput(file)) {
      logger.warn('[remoteAgentFile] File is outside remote agent access', {
        fileId: file.file_id,
        userId: req.user?.id,
      });
      res.status(403).json({
        error: 'Forbidden',
        message: 'Insufficient permissions to access this file',
      });
      return;
    }
    try {
      await serveFile(req, res, file, { disposition: 'attachment' });
    } catch (error) {
      logger.error('[remoteAgentFile] Could not send file', {
        fileId: file.file_id,
        ...getSafeErrorMetadata(error),
      });
      if (res.headersSent) {
        res.destroy();
        return;
      }
      for (const header of ['ETag', 'Content-Type', 'Content-Disposition']) {
        res.removeHeader(header);
      }
      res.status(500).json({ error: 'Internal Server Error', message: 'Error downloading file' });
    }
  };
}
