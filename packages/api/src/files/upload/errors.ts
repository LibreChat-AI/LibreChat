/** A direct audio attachment must be representable before the upload is persisted. */
export class UnsupportedProviderAudioError extends Error {
  readonly userErrorStatusCode = 415;

  constructor() {
    super('com_error_files_provider_audio_format');
    this.name = 'UnsupportedProviderAudioError';
  }
}

/** A file sent straight to the model must be of a type that the model's provider is sent. */
export class UnsupportedProviderFileError extends Error {
  readonly userErrorStatusCode = 415;

  constructor() {
    super('com_error_files_provider_type');
    this.name = 'UnsupportedProviderFileError';
  }
}

/** Expected admission pressure, not a malformed document or an internal failure. */
export class SpreadsheetBusyError extends Error {
  readonly code = 'SPREADSHEET_BUSY';
  readonly userErrorStatusCode = 503;

  constructor() {
    super('Spreadsheet processing is busy; retry later.');
    this.name = 'SpreadsheetBusyError';
  }
}

/** The document itself could not be read: protected, damaged or too large. */
export class DocumentReadError extends Error {
  readonly userErrorStatusCode = 422;

  constructor(readonly code: string) {
    super('com_error_files_document_unreadable');
    this.name = 'DocumentReadError';
  }
}

/** Nobody could look at the document, so a later attempt may succeed. */
export class DocumentServiceError extends Error {
  readonly userErrorStatusCode = 503;

  constructor(readonly code: 'UNAVAILABLE' | 'BUSY') {
    super(
      code === 'BUSY' ? 'com_error_files_documents_busy' : 'com_error_files_documents_unavailable',
    );
    this.name = 'DocumentServiceError';
  }
}

/** Nobody could work on the picture, so a later attempt may succeed. */
export class PictureServiceError extends Error {
  readonly userErrorStatusCode = 503;

  constructor(readonly code: 'UNAVAILABLE' | 'BUSY') {
    super('com_error_files_pictures_unavailable');
    this.name = 'PictureServiceError';
  }
}

export interface PictureFailure {
  status: number;
  body: { message: string } | { error: string };
}

/** The answer to a request whose picture nobody could work on, and `other` for any other error. */
export function pictureFailure(error: unknown, other: PictureFailure): PictureFailure {
  return error instanceof PictureServiceError
    ? { status: error.userErrorStatusCode, body: { message: error.message } }
    : other;
}

/** The deployment has no Code Interpreter service to receive an upload. */
export class CodeUploadsNotConfiguredError extends Error {
  readonly code = 'CODE_UPLOADS_NOT_CONFIGURED';

  constructor() {
    super('Configure LIBRECHAT_CODE_BASEURL or LIBRECHAT_CODE_API_KEY for code uploads.');
    this.name = 'CodeUploadsNotConfiguredError';
  }
}

/** Uploaded text file cannot be decoded cleanly as supported plain text. */
export class UnsupportedTextEncodingError extends Error {
  readonly code = 'UNSUPPORTED_TEXT_ENCODING';
  readonly userErrorStatusCode = 400;
  readonly reason?: string;

  constructor(reason?: string) {
    super('com_error_files_unsupported_text_encoding');
    this.name = 'UnsupportedTextEncodingError';
    this.reason = reason;
  }
}

/** Uploaded file produced no readable text on a text extraction path. */
export class EmptyExtractedTextError extends Error {
  readonly code = 'EMPTY_EXTRACTED_TEXT';
  readonly userErrorStatusCode = 400;
  readonly reason?: string;

  constructor(reason?: string) {
    super('com_error_files_no_readable_text');
    this.name = 'EmptyExtractedTextError';
    this.reason = reason;
  }
}

/** Uploaded image could not be decoded as a valid image. */
export class InvalidImageError extends Error {
  readonly code = 'INVALID_IMAGE';
  readonly userErrorStatusCode = 422;

  constructor(readonly reason?: string) {
    super('com_error_files_invalid_image');
    this.name = 'InvalidImageError';
  }
}

/** Upload refused by client-facing validation, limits, or destination policy. */
export class UploadRefusalError extends Error {
  readonly userErrorStatusCode: number;
  readonly code?: string;
  readonly userMessage?: string;
  readonly userMessageParams?: Record<string, string | number>;
  readonly redactedMessage?: string;

  constructor(
    message: string,
    statusCode: number,
    options?: {
      code?: string;
      userMessage?: string;
      userMessageParams?: Record<string, string | number>;
      redactedMessage?: string;
    },
  ) {
    super(message);
    this.name = 'UploadRefusalError';
    this.userErrorStatusCode = statusCode;
    this.code = options?.code;
    this.userMessage = options?.userMessage;
    this.userMessageParams = options?.userMessageParams;
    this.redactedMessage = options?.redactedMessage;
  }
}
