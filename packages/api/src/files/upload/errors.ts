/** A direct audio attachment must be representable before the upload is persisted. */
export class UnsupportedProviderAudioError extends Error {
  readonly userErrorStatusCode = 415;

  constructor() {
    super('com_error_files_provider_audio_format');
    this.name = 'UnsupportedProviderAudioError';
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
