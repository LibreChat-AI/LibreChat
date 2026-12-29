import axios from 'axios';
import FormData from 'form-data';
import { createReadStream } from 'fs';
import { logger } from '@librechat/data-schemas';
import { FileSources } from 'librechat-data-provider';
import type { DecodeTextOptions } from './decode';
import type { TurnCaller } from '~/agents/scope';
import { getFileExtractionLogDetails, hasUsableExtractedText } from './extract';
import { logAxiosError, readFileAsBuffer } from '~/utils';
import { EmptyExtractedTextError } from './upload/errors';
import { getRagFileOptions } from './rag/upload';
import { generateRagToken } from '~/crypto/jwt';
import { decodeTextBuffer } from './decode';
import { isMarkdownFile } from './mime';

/**
 * Attempts to parse text using RAG API, falls back to native text parsing.
 * @param params - The parameters object
 * @param params.req - The Express request object
 * @param params.file - The uploaded file
 * @param params.file_id - The file ID
 * @param params.allowNativeFallback - When false, throw instead of falling back to native parsing
 *   if the RAG API is unavailable or returns empty text. Callers handling document types
 *   (docx/pdf/etc.) set this so a RAG outage can be routed to the built-in document parser rather
 *   than degraded to raw bytes.
 * @param params.ragApiUrl - Optional RAG API base URL supplied by the caller.
 * @param params.allowWindows1252 - Optional Windows-1252 fallback policy supplied by the caller.
 * @returns
 */
export async function parseText({
  req,
  file,
  file_id,
  allowNativeFallback = true,
  ragApiUrl = process.env.RAG_API_URL,
  allowWindows1252 = req.config?.fileConfig?.text?.allowWindows1252Fallback ?? true,
}: {
  req: TurnCaller;
  file: Express.Multer.File;
  file_id: string;
  allowNativeFallback?: boolean;
  ragApiUrl?: string;
  allowWindows1252?: boolean;
}): Promise<{ text: string; bytes: number; source: string }> {
  const getExtractionLogDetails = (error: unknown) =>
    getFileExtractionLogDetails({
      filters: req.config?.filters,
      filename: file.originalname,
      fileId: file_id,
      error,
    });
  const { contentProtected, fileLabel } = getExtractionLogDetails(undefined);
  const logRagError = (message: string, error: unknown): void => {
    if (!contentProtected) {
      logAxiosError({ message, error });
      return;
    }
    logger.error(message, getExtractionLogDetails(error).errorMetadata);
  };
  const decodeOptions: DecodeTextOptions = {
    allowWindows1252,
  };
  const parseNativeUsable = async (): Promise<{ text: string; bytes: number; source: string }> => {
    const result = await parseTextNative(file, decodeOptions);
    if (!hasUsableExtractedText(result.text)) {
      throw new EmptyExtractedTextError('File contains no readable text');
    }
    return result;
  };
  const nativeFallback = (): Promise<{ text: string; bytes: number; source: string }> => {
    if (!allowNativeFallback) {
      throw new Error(
        `[parseText] RAG text extraction unavailable for ${fileLabel} and native fallback is disabled`,
      );
    }
    return parseNativeUsable();
  };

  const trimmedRagUrl = ragApiUrl?.trim();
  if (!trimmedRagUrl) {
    logger.debug('[parseText] RAG_API_URL not defined');
    return nativeFallback();
  }

  if (allowNativeFallback && isMarkdownFile(file)) {
    const markdownFileLabel = contentProtected ? fileLabel : file.originalname;
    logger.debug(
      `[parseText] Markdown file detected (${markdownFileLabel}, ${file.mimetype}), using native parsing to preserve raw formatting`,
    );
    return parseNativeUsable();
  }

  const userId = req.user?.id;
  if (!userId) {
    logger.debug('[parseText] No user ID provided');
    return nativeFallback();
  }

  try {
    const healthResponse = await axios.get(`${trimmedRagUrl}/health`, {
      timeout: 10000,
    });
    if (healthResponse?.statusText !== 'OK' && healthResponse?.status !== 200) {
      logger.debug('[parseText] RAG API health check failed');
      return nativeFallback();
    }
  } catch (healthError) {
    logRagError('[parseText] RAG API health check failed:', healthError);
    return nativeFallback();
  }

  let ragText: string;
  try {
    const jwtToken = await generateRagToken(userId);
    const formData = new FormData();
    formData.append('file_id', file_id);
    formData.append('file', createReadStream(file.path), getRagFileOptions(file));

    const formHeaders = formData.getHeaders();

    const response = await axios.post(`${trimmedRagUrl}/text`, formData, {
      headers: {
        Authorization: `Bearer ${jwtToken}`,
        accept: 'application/json',
        ...formHeaders,
      },
      timeout: 300000,
    });

    const responseData = response.data;
    logger.debug(`[parseText] RAG API completed successfully (${response.status})`);

    if (
      responseData == null ||
      typeof responseData !== 'object' ||
      !('text' in responseData) ||
      typeof responseData.text !== 'string'
    ) {
      throw new Error('RAG API did not return parsed text');
    }

    ragText = responseData.text;
  } catch (error) {
    logRagError('[parseText] RAG API text parsing failed', error);
    return nativeFallback();
  }

  if (!hasUsableExtractedText(ragText)) {
    logger.warn(
      `[parseText] RAG API returned empty text for ${fileLabel}${allowNativeFallback ? ', falling back to native parsing' : ''}`,
    );
    if (!allowNativeFallback) {
      throw new EmptyExtractedTextError('RAG API returned no readable text');
    }
    return parseNativeUsable();
  }

  return {
    text: ragText,
    bytes: Buffer.byteLength(ragText, 'utf8'),
    source: FileSources.text,
  };
}

/**
 * Native JavaScript text parsing fallback
 * Simple text file reading - complex formats handled by RAG API
 * @param file - The uploaded file
 * @returns
 */
export async function parseTextNative(
  file: Express.Multer.File,
  options?: DecodeTextOptions,
): Promise<{
  text: string;
  bytes: number;
  source: string;
}> {
  const { content: buffer } = await readFileAsBuffer(file.path, {
    fileSize: file.size,
  });
  const text = decodeTextBuffer(buffer, options);

  return {
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    source: FileSources.text,
  };
}
