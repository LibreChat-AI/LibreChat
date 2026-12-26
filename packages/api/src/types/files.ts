import type { IMongoFile } from '@librechat/data-schemas';
import type { Readable } from 'stream';
import type { FileStorageDeletionObserver } from '~/files/dispatch';
import type { DownloadURLParams } from '~/storage/types';
import type { TurnCaller } from '~/agents/scope';
import type { RequestUser } from './http';
/** How a speech provider is reached. */
export interface SpeechTransport {
  allowedAddresses?: string[];
  /** The provider's host is the one librechat.yaml sets, not one from a stored override. */
  operatorHost?: boolean;
}

export interface STTService {
  getInstance(): Promise<STTService>;
  getProviderSchema(req: TurnCaller): Promise<[string, object, SpeechTransport]>;
  sttRequest(
    provider: string,
    schema: object,
    params: { audioBuffer: Buffer; audioFile: AudioFileInfo; user?: Partial<RequestUser> },
    transport?: SpeechTransport,
  ): Promise<string>;
}

export interface AudioFileInfo {
  originalname: string;
  mimetype: string;
  size: number;
}

export interface FileObject {
  path: string;
  originalname: string;
  mimetype: string;
  size: number;
}

export interface AudioProcessingResult {
  text: string;
  bytes: number;
}

/** Google video block format */
export interface GoogleVideoBlock {
  type: 'media';
  mimeType: string;
  data: string;
}

/** OpenAI-compatible video block format (OpenRouter, vLLM, configured custom endpoints) */
export interface OpenRouterVideoBlock {
  type: 'video_url';
  video_url: {
    url: string;
  };
}

export type VideoBlock = GoogleVideoBlock | OpenRouterVideoBlock;

export interface VideoResult {
  videos: VideoBlock[];
  files: Array<{
    file_id?: string;
    temp_file_id?: string;
    filepath: string;
    source?: string;
    filename: string;
    type: string;
  }>;
}

/** Anthropic document block format */
export interface AnthropicDocumentBlock {
  type: 'document';
  source: {
    type: string;
    media_type: string;
    data: string;
  };
  context?: string;
  title?: string;
  cache_control?: { type: string };
  citations?: { enabled: boolean };
}

/** Google document block format */
export interface GoogleDocumentBlock {
  type: 'media';
  mimeType: string;
  data: string;
}

/** OpenAI file block format */
export interface OpenAIFileBlock {
  type: 'file';
  file: {
    filename: string;
    file_data: string;
  };
}

/** OpenAI-compatible text part carrying a textual document's decoded contents */
export interface OpenAITextDocumentBlock {
  type: 'text';
  text: string;
}

/** OpenAI Responses API file format */
export interface OpenAIInputFileBlock {
  type: 'input_file';
  detail?: 'auto' | 'low' | 'high';
  filename: string;
  file_data: string;
}

/**
 * Bedrock document as LangChain's standard base64 file block. The agents SDK decodes it into a
 * Converse `document` at request time; until then it serializes as a string, not a byte array.
 */
export interface BedrockDocumentBlock {
  type: 'file';
  source_type: 'base64';
  mime_type: string;
  data: string;
  metadata: { name: string };
}

/**
 * A document in a history that agents on different providers read, as LangChain's standard
 * base64 file block. The agents SDK converts it into each agent's own document format, and
 * leaves it out for a provider that cannot read its type.
 */
export interface SharedDocumentBlock {
  type: 'file';
  source_type: 'base64';
  mime_type: string;
  data: string;
  metadata: {
    /** The name Bedrock reads, in the characters it accepts. */
    name: string;
    /** The name OpenAI's file parts carry. */
    filename: string;
    /** Anthropic's document context and citations. */
    context?: string;
    citations: { enabled: boolean };
  };
}

export type DocumentBlock =
  | AnthropicDocumentBlock
  | GoogleDocumentBlock
  | OpenAIFileBlock
  | OpenAITextDocumentBlock
  | OpenAIInputFileBlock
  | BedrockDocumentBlock
  | SharedDocumentBlock;

/** Why a provider-bound attachment was not sent to the model. */
export type AttachmentOmissionReason = 'unsupported_type' | 'text_limit';

/** A provider-bound attachment the model did not receive. */
export interface OmittedAttachment {
  file_id?: string;
  filename: string;
  type: string;
  reason: AttachmentOmissionReason;
}

export interface DocumentResult {
  documents: DocumentBlock[];
  files: Array<{
    file_id?: string;
    temp_file_id?: string;
    filepath: string;
    source?: string;
    filename: string;
    type: string;
  }>;
  /** Attachments this call did not send, so the caller can reject or report them. */
  omitted?: OmittedAttachment[];
}

/** Google audio block format */
export interface GoogleAudioBlock {
  type: 'media';
  mimeType: string;
  data: string;
}

/** OpenAI-compatible audio block format (OpenRouter, vLLM, configured custom endpoints) */
export interface OpenRouterAudioBlock {
  type: 'input_audio';
  input_audio: {
    data: string;
    format: string;
  };
}

export type AudioBlock = GoogleAudioBlock | OpenRouterAudioBlock;

export interface AudioResult {
  audios: AudioBlock[];
  files: Array<{
    file_id?: string;
    temp_file_id?: string;
    filepath: string;
    source?: string;
    filename: string;
    type: string;
  }>;
}

export interface ProcessedFile<T = IMongoFile> {
  file: T;
  content: string;
  metadata: {
    file_id: string;
    temp_file_id?: string;
    filepath: string;
    source?: string;
    filename: string;
    type: string;
  };
}

/** Subset of storage strategy functions needed by download and delete access flows. */
export interface StrategyFunctions {
  /** Canonical object identity independent of renewable delivery URLs. */
  getStorageKey?: (file: { filepath: string; storageKey?: string | null }) => string;
  getDownloadStream: (
    req: TurnCaller,
    filepath: string,
    options?: { signal?: AbortSignal },
  ) => Promise<Readable>;
  getDownloadURL?: (params: DownloadURLParams) => Promise<string>;
  deleteFile?: (
    req: TurnCaller,
    file: {
      filepath: string;
      storageKey?: string | null;
      storageRegion?: string | null;
      user?: string;
      tenantId?: string | null;
    },
    client?: unknown,
    onDelete?: FileStorageDeletionObserver,
  ) => Promise<void>;
}
